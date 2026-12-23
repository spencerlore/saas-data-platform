import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isPlural, leadsWithRank, namedValue, percentMisleads, PERCENT_LIMIT, saysChange, singular, upperFirst, withoutPeriod } from '../../platform/words.ts';

test('a label is plural when what it counts is: the words before the first "of", "on", "in" and the like', () => {
  for (const label of ['Orders', 'Active customers', 'Units sold', 'Companies under 6 months of cash', 'Deals seen', 'Open deals', 'Commitments', 'Distributions paid in the period', 'Proceeds received', 'Subscriptions (active)']) {
    assert.equal(isPlural(label), true, label);
  }
  for (const label of ['Revenue', 'Cost of goods', 'Stock on hand', 'Change in valuations (markups less write-downs)', 'Net asset value (investors\' share after fees)', 'Share of deals seen that we invest in', 'Gross margin', 'Churn in accounts', 'Status', 'Margin %', '']) {
    assert.equal(isPlural(label), false, label);
  }
});

test('one of a plural label', () => {
  assert.equal(singular('Companies under 6 months of cash'), 'Company under 6 months of cash');
  assert.equal(singular('Open deals'), 'Open deal');
  assert.equal(singular('Units sold'), 'Unit sold');
  assert.equal(singular('Active customers'), 'Active customer');
  assert.equal(singular('Boxes shipped'), 'Box shipped');
  assert.equal(singular('Stock on hand'), 'Stock on hand');
});

test('a label that is itself a change', () => {
  assert.equal(saysChange('Change in valuations (markups less write-downs)'), true);
  assert.equal(saysChange('Net changes to stock'), true);
  assert.equal(saysChange('Exchange gains'), false);
  assert.equal(saysChange('Revenue growth'), false);
});

test('a label loses "in the period" beside a period of the sentence\'s own', () => {
  assert.equal(withoutPeriod('Distributions paid in the period'), 'Distributions paid');
  assert.equal(withoutPeriod('Capital called over the period'), 'Capital called');
  assert.equal(withoutPeriod('Revenue'), 'Revenue');
  assert.equal(withoutPeriod('Paid-in capital (to date)'), 'Paid-in capital (to date)');
});

test('a percentage misleads from nothing, across zero, and past three times the earlier figure', () => {
  assert.equal(PERCENT_LIMIT, 3);
  assert.equal(percentMisleads(5, 0), true);
  assert.equal(percentMisleads(-6.8, 4), true);
  assert.equal(percentMisleads(4, -6.8), true);
  assert.equal(percentMisleads(28, 1.1), true);
  assert.equal(percentMisleads(400, 100), false);
  assert.equal(percentMisleads(401, 100), true);
  assert.equal(percentMisleads(0, 100), false);
  assert.equal(percentMisleads(-3, -2), false);
  assert.equal(percentMisleads(17.1, 19.7), false);
});

test('a value is named with its dimension only when it needs it', () => {
  // The value already says what it is.
  assert.equal(namedValue('fund', 'Fund I'), 'Fund I');
  assert.equal(namedValue('target fund', 'Fund III', 3), 'Fund III');
  assert.equal(namedValue('account', 'Savings accounts'), 'Savings accounts');
  // Many values: names, which stand alone.
  assert.equal(namedValue('company', 'Brackenvolt', 38), 'Brackenvolt');
  assert.equal(namedValue('customer', 'Alder Hardware', 60), 'Alder Hardware');
  // A handful of values under a one-word dimension.
  assert.equal(namedValue('region', 'North', 4), 'the North region');
  assert.equal(namedValue('sector', 'climate hardware'), 'the climate hardware sector');
  // A longer dimension leads.
  assert.equal(namedValue('lead partner', 'Marguerite Tolland', 4), 'lead partner Marguerite Tolland');
  assert.equal(namedValue('round at entry', 'seed', 3), 'round at entry seed');
});

test('a label that opens with a word for one end of a list', () => {
  assert.equal(leadsWithRank('Shortest runway (months of cash)'), true);
  assert.equal(leadsWithRank('Top speed'), true);
  assert.equal(leadsWithRank('Revenue'), false);
  assert.equal(leadsWithRank('Mostly paid orders'), false);
});

test('the first letter of a sentence', () => {
  assert.equal(upperFirst('climate hardware'), 'Climate hardware');
  assert.equal(upperFirst('Fund I'), 'Fund I');
  assert.equal(upperFirst(''), '');
});
