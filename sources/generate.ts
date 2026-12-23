// The made-up company behind the source files: Tarnbeck, which sells maintenance software to factories.
//
// One history is worked out from the seed, from the first day of the calendar to the last: trials and
// subscriptions, the invoices they raise, the sales team's deals, what each workspace did in the product and
// the tickets it sent to support. initial() and filesFor(day) only cut that history into files, the way each
// source system would export it, so the same seed always gives the same files in any order.
//
// The mess is planted on purpose, because the loader and the models have to cope with it:
//  - one company goes by a cus_ id in billing, an ACC- id in the CRM and a ws_ id in the product tool;
//  - the CRM carries the billing id on most customer accounts, mistyped on a few; finance keeps a hand-typed
//    matching tab for some of the rest; names differ by a legal suffix, capitals or a leading "The";
//  - a few companies signed up twice in billing (a second site), and a few CRM accounts are duplicates;
//  - internal test accounts sit in billing and in the usage export like any customer;
//  - plans change mid-month, yearly plans are invoiced twelve months up front, discounts run out;
//  - some billing events are typed in late, after the month they took effect in has been reported;
//  - a full refund in the first days undoes a sale; invoices change after they are issued;
//  - the usage export restates its last three days every night; tickets lose their workspace or topic.
//
// Three things happen in 2026 that the numbers should show: the Crew plan's monthly price goes up on 1 July,
// two outbound reps start on 4 May, and mobile release 4.2 breaks offline sync from 8 to 29 September.
// Their sizes are set by the tables below, not left to chance: how many customers leave each month and why,
// how many deals each lead source wins and loses, how many tickets come in on each topic. Who leaves in
// those months is picked so that the share of last year's revenue still there follows a set path.
//
// Only plain arithmetic is used (no sin, exp or pow), so every machine gets the same history.

import { addDays, addPeriods, diffDays, endOf, rng, startOf, toCsv, weekday } from '../platform/text.ts';
import type { CreateSource, LandingFile, Scale, Value } from '../platform/types.ts';

type PlanCode = 'starter' | 'crew' | 'factory' | 'enterprise';
type Interval = 'month' | 'year';
type Reason = 'too_expensive' | 'missing_feature' | 'switched_tool' | 'site_closed' | 'payment_failed' | 'not_renewed' | '';

// ------------------------------------------------------------------------------------------------ the planted sizes

const TE: Reason = 'too_expensive';
const MF: Reason = 'missing_feature';
const ST: Reason = 'switched_tool';
const SC: Reason = 'site_closed';
const PF: Reason = 'payment_failed';
const NR: Reason = 'not_renewed';
const NO: Reason = '';

const times = (n: number, reason: Reason): Reason[] => Array.from({ length: n }, () => reason);

/** Deals closed in one quarter or month, by lead source: [new business, expansion]. */
interface DealSpec {
  won: Record<string, [number, number]>;
  lost: Record<string, [number, number]>;
}

interface OutboundCohort {
  /** The month the deals were created in. */
  month: string;
  created: number;
  /** How the cohort ends: lost or won in a given month. What is left stays open. */
  ends: { outcome: 'won' | 'lost'; month: string; count: number }[];
}

interface Size {
  /** Trials started per month: base + slope * months since the start. */
  trials: [number, number];
  /** Deals closed per quarter from sources other than outbound, 2024 Q1 to 2026 Q1. */
  closed: number[];
  won: number[];
  expansionWon: number[];
  /** Outbound before the two reps were hired. */
  outboundClosed: number[];
  outboundWon: number[];
  /** The quarters and months the outbound story sits in, written out. */
  deals: Record<string, DealSpec>;
  outbound: OutboundCohort[];
  /** Pipeline created, to steer the amounts typed on deals: [others, outbound]. */
  pipeline: Record<string, [number, number]>;
  /** Cancellations by plan and term for the months around the price rise: one reason per customer. */
  cancels: Record<string, Record<string, Reason[]>>;
  /** Crew customers on monthly billing who step down to Starter. */
  stepDowns: Record<string, number>;
  testAccounts: number;
  testCancelled: number;
  secondSites: number[];
  refundedInDays: number;
  mapRows: number;
  /** Customers the CRM cannot be tied to without help: [sales-led, self-serve]. */
  hardToMatch: [number, number];
  /** Tickets: base + slope * months since the start, and the months the mobile release sits in. */
  tickets: [number, number];
  ticketMonths: Record<string, { total: number; mobile: number }>;
  leads: number;
  openDeals: number;
  comeBacks: number;
}

const SOURCES = ['Inbound', 'Referral', 'Partner', 'Event'];

const SIZES: Record<Scale, Size> = {
  full: {
    trials: [29.8, 3.48],
    closed: [8, 14, 20, 27, 34, 42, 50, 58, 64],
    won: [3, 5, 6, 8, 10, 12, 14, 17, 19],
    expansionWon: [0, 0, 1, 1, 2, 2, 3, 4, 4],
    outboundClosed: [0, 0, 2, 2, 3, 3, 4, 4, 5],
    outboundWon: [0, 0, 1, 1, 1, 1, 1, 1, 0],
    deals: {
      '2026-Q2': {
        won: { Inbound: [8, 2], Referral: [5, 1], Partner: [3, 1], Event: [3, 1] },
        lost: { Inbound: [15, 5], Referral: [7, 3], Partner: [7, 2], Event: [7, 2] },
      },
      '2026-Q3': {
        won: { Inbound: [8, 2], Referral: [5, 1], Partner: [3, 1], Event: [3, 1] },
        lost: { Inbound: [18, 2], Referral: [8, 2], Partner: [8, 1], Event: [8, 1] },
      },
      '2026-10': {
        won: { Inbound: [3, 1], Referral: [2, 0], Partner: [1, 1], Event: [1, 0] },
        lost: { Inbound: [7, 2], Referral: [4, 1], Partner: [3, 1], Event: [3, 0] },
      },
      '2026-11': {
        won: { Inbound: [3, 1], Referral: [2, 0], Partner: [1, 0], Event: [1, 0] },
        lost: { Inbound: [6, 1], Referral: [3, 1], Partner: [3, 0], Event: [2, 0] },
      },
    },
    outbound: [
      { month: '2026-05', created: 6, ends: [{ outcome: 'lost', month: '2026-06', count: 6 }] },
      { month: '2026-06', created: 24, ends: [{ outcome: 'lost', month: '2026-07', count: 21 }, { outcome: 'won', month: '2026-08', count: 3 }] },
      { month: '2026-07', created: 26, ends: [{ outcome: 'lost', month: '2026-08', count: 22 }, { outcome: 'won', month: '2026-09', count: 2 }, { outcome: 'lost', month: '2026-10', count: 2 }] },
      { month: '2026-08', created: 26, ends: [{ outcome: 'lost', month: '2026-09', count: 9 }, { outcome: 'lost', month: '2026-10', count: 13 }, { outcome: 'won', month: '2026-10', count: 2 }, { outcome: 'lost', month: '2026-11', count: 2 }] },
      { month: '2026-09', created: 20, ends: [{ outcome: 'lost', month: '2026-10', count: 8 }, { outcome: 'won', month: '2026-11', count: 2 }, { outcome: 'lost', month: '2026-11', count: 8 }] },
      { month: '2026-10', created: 22, ends: [{ outcome: 'lost', month: '2026-11', count: 12 }] },
      { month: '2026-11', created: 18, ends: [] },
    ],
    pipeline: { '2026-Q2': [1500000, 500000], '2026-Q3': [1500000, 1200000] },
    cancels: {
      'crew-month': {
        '2026-04': [TE, MF, ST, ST, PF, NO, NO],
        '2026-05': [TE, MF, ST, ST, PF, NO, NO],
        '2026-06': [TE, MF, ST, ST, PF, NO, NO],
        '2026-07': [...times(9, TE), ...times(4, NO), PF, ST, MF],
        '2026-08': [...times(9, TE), ...times(4, NO), PF, ST, ST, MF],
        '2026-09': [...times(6, TE), ...times(3, NO), PF, ST, MF],
        '2026-10': [...times(6, TE), NO, NO, PF, ST, MF],
        '2026-11': [TE, TE, MF, ST, ST, PF, NO],
      },
      'starter-month': {
        '2026-04': [ST, MF, NO, PF, SC],
        '2026-05': [ST, MF, NO, PF, SC],
        '2026-06': [ST, MF, NO, PF, SC],
        '2026-07': [ST, MF, NO, PF, SC],
        '2026-08': [ST, MF, NO, PF, SC],
        '2026-09': [ST, MF, NO, PF, SC],
        '2026-10': [ST, MF, NO, PF, SC],
        '2026-11': [ST, MF, NO, PF, SC],
      },
      'crew-year': {
        '2026-04': [NR], '2026-05': [NR], '2026-06': [NR], '2026-07': [NR], '2026-08': [NR, TE], '2026-09': [NR], '2026-10': [NR], '2026-11': [NR],
      },
      'starter-year': {
        '2026-04': [], '2026-05': [NR], '2026-06': [], '2026-07': [], '2026-08': [NR], '2026-09': [], '2026-10': [], '2026-11': [],
      },
      'factory-year': {
        '2026-04': [NR], '2026-05': [ST], '2026-06': [NR], '2026-07': [NR], '2026-08': [SC, NR], '2026-09': [ST], '2026-10': [NR, ST], '2026-11': [NR],
      },
      'enterprise-year': {
        '2026-01': [], '2026-02': [], '2026-03': [], '2026-04': [], '2026-05': [], '2026-06': [], '2026-07': [], '2026-08': [], '2026-09': [], '2026-10': [], '2026-11': [],
      },
    },
    stepDowns: { '2026-04': 2, '2026-05': 2, '2026-06': 1, '2026-07': 6, '2026-08': 6, '2026-09': 5, '2026-10': 4, '2026-11': 2 },
    testAccounts: 26,
    testCancelled: 2,
    secondSites: [14, 17, 19, 21, 23, 25, 27, 29, 30, 32],
    refundedInDays: 55,
    mapRows: 58,
    hardToMatch: [2, 4],
    tickets: [176, 2.3],
    ticketMonths: {
      '2026-08': { total: 261, mobile: 29 },
      '2026-09': { total: 421, mobile: 188 },
      '2026-10': { total: 276, mobile: 42 },
      '2026-11': { total: 266, mobile: 29 },
    },
    leads: 80,
    openDeals: 12,
    comeBacks: 0.7,
  },
  small: {
    trials: [7.45, 0.87],
    closed: [2, 3, 5, 7, 8, 10, 12, 14, 16],
    won: [1, 1, 2, 2, 3, 3, 4, 4, 5],
    expansionWon: [0, 0, 0, 0, 0, 1, 1, 1, 1],
    outboundClosed: [0, 0, 0, 1, 1, 1, 1, 1, 1],
    outboundWon: [0, 0, 0, 0, 1, 0, 0, 1, 0],
    deals: {
      '2026-Q2': {
        won: { Inbound: [2, 1], Referral: [1, 0], Partner: [1, 0], Event: [1, 0] },
        lost: { Inbound: [3, 2], Referral: [2, 1], Partner: [2, 0], Event: [2, 0] },
      },
      '2026-Q3': {
        won: { Inbound: [2, 1], Referral: [1, 0], Partner: [1, 0], Event: [1, 0] },
        lost: { Inbound: [5, 0], Referral: [2, 1], Partner: [2, 0], Event: [2, 0] },
      },
      '2026-10': {
        won: { Inbound: [1, 0], Referral: [1, 0], Partner: [0, 0], Event: [0, 0] },
        lost: { Inbound: [2, 1], Referral: [1, 0], Partner: [1, 0], Event: [1, 0] },
      },
      '2026-11': {
        won: { Inbound: [1, 0], Referral: [0, 0], Partner: [1, 0], Event: [0, 0] },
        lost: { Inbound: [2, 0], Referral: [1, 0], Partner: [1, 0], Event: [0, 0] },
      },
    },
    outbound: [
      { month: '2026-05', created: 2, ends: [{ outcome: 'lost', month: '2026-06', count: 2 }] },
      { month: '2026-06', created: 6, ends: [{ outcome: 'lost', month: '2026-07', count: 5 }, { outcome: 'won', month: '2026-08', count: 1 }] },
      { month: '2026-07', created: 6, ends: [{ outcome: 'lost', month: '2026-08', count: 5 }, { outcome: 'lost', month: '2026-10', count: 1 }] },
      { month: '2026-08', created: 6, ends: [{ outcome: 'lost', month: '2026-09', count: 3 }, { outcome: 'lost', month: '2026-10', count: 3 }] },
      { month: '2026-09', created: 5, ends: [{ outcome: 'lost', month: '2026-10', count: 2 }, { outcome: 'lost', month: '2026-11', count: 2 }, { outcome: 'won', month: '2026-11', count: 1 }] },
      { month: '2026-10', created: 5, ends: [{ outcome: 'lost', month: '2026-11', count: 3 }] },
      { month: '2026-11', created: 4, ends: [] },
    ],
    pipeline: { '2026-Q2': [375000, 125000], '2026-Q3': [375000, 300000] },
    cancels: {
      'crew-month': {
        '2026-04': [ST, NO],
        '2026-05': [TE, PF],
        '2026-06': [MF],
        '2026-07': [TE, TE, TE, NO, ST],
        '2026-08': [TE, TE, NO, PF],
        '2026-09': [TE, NO, MF],
        '2026-10': [TE, TE, NO],
        '2026-11': [TE, ST],
      },
      'starter-month': {
        '2026-04': [ST], '2026-05': [NO], '2026-06': [PF], '2026-07': [ST], '2026-08': [NO], '2026-09': [PF], '2026-10': [MF], '2026-11': [ST],
      },
      'crew-year': {
        '2026-04': [], '2026-05': [NR], '2026-06': [], '2026-07': [], '2026-08': [NR], '2026-09': [], '2026-10': [], '2026-11': [],
      },
      'starter-year': {
        '2026-04': [], '2026-05': [], '2026-06': [], '2026-07': [], '2026-08': [], '2026-09': [], '2026-10': [], '2026-11': [],
      },
      'factory-year': {
        '2026-04': [], '2026-05': [], '2026-06': [], '2026-07': [], '2026-08': [], '2026-09': [], '2026-10': [NR], '2026-11': [],
      },
      'enterprise-year': {
        '2026-01': [], '2026-02': [], '2026-03': [], '2026-04': [], '2026-05': [], '2026-06': [], '2026-07': [], '2026-08': [], '2026-09': [], '2026-10': [], '2026-11': [],
      },
    },
    stepDowns: { '2026-04': 0, '2026-05': 1, '2026-06': 0, '2026-07': 2, '2026-08': 1, '2026-09': 1, '2026-10': 1, '2026-11': 0 },
    testAccounts: 7,
    testCancelled: 1,
    secondSites: [19, 27, 31],
    refundedInDays: 55,
    mapRows: 14,
    hardToMatch: [0, 1],
    tickets: [44, 0.575],
    ticketMonths: {
      '2026-08': { total: 65, mobile: 8 },
      '2026-09': { total: 105, mobile: 48 },
      '2026-10': { total: 69, mobile: 11 },
      '2026-11': { total: 67, mobile: 8 },
    },
    leads: 20,
    openDeals: 3,
    comeBacks: 0.18,
  },
};

// ------------------------------------------------------------------------------------------------ fixed lists

const PRICE_RISE = '2026-07-01';
const OUTBOUND_START = '2026-05-04';
const RELEASE_DAY = '2026-09-08';
const FIX_DAY = '2026-09-29';
/** The month after the fix, when the last of the sync tickets came in. */
const AFTER_FIX = '2026-10';
const USAGE_STARTS = '2025-09-01';
const MAP_CHANGE_DAY = '2026-11-05';
const AMOUNT_EDIT_DAY = '2026-10-30';

const SYLLABLES = ['zu', 'vo', 'ka', 'ri', 'mel', 'tho', 'bri', 'quo', 'nax', 'fen', 'dor', 'yil', 'sha', 'pru', 'gex', 'lom', 'tav', 'ush', 'wem', 'cid', 'hob', 'jur', 'opt', 'ezz'];
const TRADES = [
  'Castings', 'Foundry', 'Mills', 'Tooling', 'Bottling', 'Polymers', 'Coatings', 'Extrusions', 'Dairy', 'Brewing', 'Stampings', 'Gears',
  'Bearings', 'Looms', 'Canning', 'Pressings', 'Moulding', 'Machining', 'Forge', 'Plating', 'Springs', 'Valves', 'Pumps', 'Fasteners',
  'Glassworks', 'Ceramics', 'Textiles', 'Laminates', 'Cables', 'Weldments',
];
const COUNTRIES: { code: string; name: string; weight: number; tax: number; legal: string }[] = [
  { code: 'US', name: 'United States', weight: 40, tax: 0, legal: 'Inc' },
  { code: 'CA', name: 'Canada', weight: 7, tax: 5, legal: 'Inc' },
  { code: 'GB', name: 'United Kingdom', weight: 14, tax: 20, legal: 'Ltd' },
  { code: 'DE', name: 'Germany', weight: 9, tax: 19, legal: 'GmbH' },
  { code: 'NL', name: 'Netherlands', weight: 4, tax: 21, legal: 'BV' },
  { code: 'FR', name: 'France', weight: 4, tax: 20, legal: 'SAS' },
  { code: 'IE', name: 'Ireland', weight: 2, tax: 23, legal: 'Ltd' },
  { code: 'SE', name: 'Sweden', weight: 2, tax: 25, legal: 'AB' },
  { code: 'PL', name: 'Poland', weight: 2, tax: 23, legal: 'Ltd' },
  { code: 'AU', name: 'Australia', weight: 6, tax: 10, legal: 'Pty' },
  { code: 'NZ', name: 'New Zealand', weight: 2, tax: 15, legal: 'Ltd' },
  { code: 'SG', name: 'Singapore', weight: 2, tax: 9, legal: 'Ltd' },
  { code: 'MX', name: 'Mexico', weight: 3, tax: 16, legal: 'SA' },
  { code: 'BR', name: 'Brazil', weight: 3, tax: 0, legal: 'SA' },
];
const INDUSTRIES = ['Food & Beverage', 'Metals', 'Plastics', 'Automotive', 'Electronics', 'Chemicals'];
const FREE_MAIL = ['mailbox.example', 'postbox.example', 'inbox.example'];
const OWN_DOMAIN = 'tarnbeck.example';
const ROLES = ['maintenance', 'planning', 'engineering', 'operations', 'workshop', 'facilities'];
const BILLING_ROLES = ['accounts', 'ap', 'finance', 'billing', 'office'];
const REPS = ['Halvard Prenn', 'Sunniva Tolcott', 'Idris Maleko', 'Perpetua Wynsham', 'Lorcan Dabrowe'];
const OUTBOUND_REPS = ['Yusra Feldhane', 'Kasimir Orlund'];
const REP_WEIGHTS = [26, 22, 20, 18, 14];
const STAGES = ['Qualified', 'Demo', 'Proposal', 'Negotiation'];
const TEST_NAMES = ['QA Sandbox', 'Demo Plant', 'QA Regression', 'Demo Works', 'QA Mobile', 'Demo Line', 'QA Billing', 'Demo Foundry'];
const TICKET_TOPICS: { name: string; weight: number }[] = [
  { name: 'Login and access', weight: 25 },
  { name: 'Billing query', weight: 16 },
  { name: 'Work order bug', weight: 27 },
  { name: 'Setup and training', weight: 25 },
  { name: '', weight: 7 },
];
const MOBILE_TOPIC = 'Mobile sync';

const CUSTOMER_COLUMNS = ['customer_id', 'company_name', 'billing_email', 'country', 'created_at', 'workspace_id', 'signup_source', 'payment_method', 'updated_at'];
const EVENT_COLUMNS = [
  'event_id', 'subscription_id', 'customer_id', 'event_type', 'effective_at', 'plan_code', 'billing_interval', 'seats', 'unit_amount',
  'discount_pct', 'discount_ends_at', 'cancel_reason', 'created_at',
];
const INVOICE_COLUMNS = [
  'invoice_id', 'doc_type', 'customer_id', 'subscription_id', 'invoice_date', 'period_start', 'period_end', 'subtotal', 'tax', 'total',
  'amount_paid', 'status', 'paid_at', 'reason', 'updated_at',
];
const PRICE_COLUMNS = ['plan_code', 'plan_name', 'motion', 'billing_interval', 'unit_amount', 'effective_from', 'effective_to', 'plan_rank'];
const MAP_COLUMNS = ['billing_customer_id', 'crm_account_id', 'note', 'added_on'];
const ACCOUNT_COLUMNS = ['account_id', 'account_name', 'website', 'industry', 'employees', 'country', 'billing_customer_id', 'created_date', 'modified_at'];
const OPPORTUNITY_COLUMNS = ['opportunity_id', 'account_id', 'opp_type', 'stage', 'amount', 'lead_source', 'owner_name', 'created_date', 'close_date', 'modified_at'];
const USAGE_COLUMNS = [
  'workspace_id', 'usage_date', 'active_users', 'work_orders_created', 'work_orders_closed', 'pm_runs', 'mobile_sessions', 'parts_moves',
  'reports_viewed', 'exported_at',
];
const TICKET_COLUMNS = ['ticket_id', 'requester_email', 'workspace_id', 'category', 'priority', 'opened_at', 'status', 'updated_at'];

// ------------------------------------------------------------------------------------------------ shapes

interface Company {
  name: string;
  domain: string;
  country: (typeof COUNTRIES)[number];
  industry: string;
  employees: number;
  freeMail: boolean;
  accounts: Account[];
  customers: Customer[];
}

interface Customer {
  id: string;
  company: Company;
  name: string;
  email: string;
  workspace: string;
  /** The billing export leaves the workspace blank for a few customers. */
  workspaceHidden: boolean;
  signupSource: string;
  paymentMethod: string;
  createdAt: string;
  test: boolean;
  sub: Subscription;
  /** Rows as the billing export sent them: [day, row]. */
  versions: [string, Value[]][];
  // What the workspace is like in the product.
  seed: number;
  engaged: boolean;
  usesMobile: boolean;
  mobileOutage: string | null;
  firstSeen: string;
  lastSeen: string;
}

interface Terms {
  plan: PlanCode;
  interval: Interval;
  seats: number;
  /** Price per seat per interval, in whole dollars. */
  unit: number;
  discount: number;
  discountEnds: string | null;
}

interface BillingEvent {
  id: string;
  sub: Subscription;
  type: string;
  effective: string;
  created: string;
  terms: Terms;
  reason: Reason | null;
}

interface Subscription extends Terms {
  id: string;
  customer: Customer;
  events: BillingEvent[];
  /** The first day it was paid for. */
  startDay?: string;
  /** The day its paid periods are counted from. */
  anchorDay?: string;
  /** The day the first payment was recorded, which is when it starts to count. */
  bookedDay?: string;
  live: boolean;
  cancelDay?: string;
  /** The last month something was done to it, so one month holds one change. */
  touched: number;
  refunded: boolean;
  cameBack: boolean;
}

interface Account {
  id: string;
  company: Company;
  name: string;
  website: string | null;
  industry: string | null;
  employees: number | null;
  country: string;
  billingId: string | null;
  createdDay: string;
  versions: [string, Value[]][];
}

interface Deal {
  id: string;
  account: string;
  type: 'New business' | 'Expansion';
  source: string;
  rep: string;
  createdDay: string;
  closeDay: string | null;
  outcome: 'won' | 'lost' | 'open';
  amount: number | null;
  /** How many of the four open stages it got through. */
  reached: number;
  amountLate: boolean;
  versions: [string, Value[]][];
}

interface Invoice {
  versions: [string, Value[]][];
}

interface Ticket {
  versions: [string, Value[]][];
}

// ------------------------------------------------------------------------------------------------ small helpers

/** Whole dollars and cents as the text a source system would send: 1234.5 is "1234.50". */
function money(amount: number): string {
  const cents = Math.round(Math.abs(amount) * 100);
  const sign = amount < 0 && cents !== 0 ? '-' : '';
  return `${sign}${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

function capital(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

const dom = (day: string): number => Number(day.slice(8, 10));
const dayOf = (stamp: string): string => stamp.slice(0, 10);

export const createSource: CreateSource = ({ seed, scale, info }) => {
  const size = SIZES[scale];
  const { start, today, end } = info.calendar;
  const firstMonth = startOf(start, 'month');

  // ---------------------------------------------------------------------------------------------- calendar

  const monthStart = (m: number): string => addPeriods(firstMonth, 'month', m);
  const monthLast = (m: number): string => endOf(monthStart(m), 'month');
  const monthOf = (day: string): number => (Number(day.slice(0, 4)) - Number(firstMonth.slice(0, 4))) * 12 + Number(day.slice(5, 7)) - Number(firstMonth.slice(5, 7));
  const monthKey = (m: number): string => monthStart(m).slice(0, 7);
  const monthOfKey = (key: string): number => monthOf(`${key}-01`);
  const lastMonth = monthOf(end);
  /** The same day of the month in month m, pulled back to the month's last day. */
  const inMonth = (m: number, day: number): string => {
    const wanted = addDays(monthStart(m), day - 1);
    return wanted > monthLast(m) ? monthLast(m) : wanted;
  };
  const addInterval = (day: string, interval: Interval): string => addPeriods(day, 'month', interval === 'year' ? 12 : 1);
  /** A start day never falls after the 28th, so a paid period ends on the same day every month. */
  const billable = (day: string): string => (dom(day) > 28 ? addDays(endOf(day, 'month'), 1) : day);

  // ---------------------------------------------------------------------------------------------- randomness

  // One stream of random numbers per subject, so changing how one is used leaves the others alone.
  const stream = (n: number): (() => number) => rng(seed * 131 + n);
  const between = (random: () => number, low: number, high: number): number => low + Math.floor(random() * (high - low + 1));
  const pick = <T>(random: () => number, list: T[]): T => list[Math.floor(random() * list.length)];
  const weighted = <T>(random: () => number, list: T[], weight: (item: T) => number): T => {
    let total = 0;
    for (const item of list) total += weight(item);
    let at = random() * total;
    for (const item of list) {
      at -= weight(item);
      if (at < 0) return item;
    }
    return list[list.length - 1];
  };
  /** 2.3 is 2 most of the time and 3 the rest, so small rates still happen at the small scale. */
  const roughly = (random: () => number, value: number): number => Math.floor(value) + (random() < value - Math.floor(value) ? 1 : 0);
  const shuffled = <T>(random: () => number, list: T[]): T[] => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  const stamp = (random: () => number, day: string): string => `${day} ${pad(between(random, 6, 20), 2)}:${pad(between(random, 0, 59), 2)}:${pad(between(random, 0, 59), 2)}`;
  const LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789';
  const usedIds = new Set<string>();
  const newId = (random: () => number, prefix: string, length: number): string => {
    for (;;) {
      let id = prefix;
      for (let i = 0; i < length; i++) id += LETTERS[Math.floor(random() * LETTERS.length)];
      if (!usedIds.has(id)) {
        usedIds.add(id);
        return id;
      }
    }
  };

  // ---------------------------------------------------------------------------------------------- prices

  const listPrice = (plan: PlanCode, interval: Interval, day: string): number => {
    if (plan === 'starter') return interval === 'month' ? 19 : 204;
    if (plan === 'crew') return interval === 'month' ? (day < PRICE_RISE ? 39 : 49) : day < PRICE_RISE ? 420 : 528;
    return interval === 'month' ? 79 : 828;
  };
  const round2 = (x: number): number => Math.round(x * 100) / 100;
  const monthly = (t: Terms, day: string): number => {
    const off = t.discount > 0 && (t.discountEnds === null || day < t.discountEnds) ? t.discount : 0;
    return (t.seats * t.unit * (100 - off)) / 100 / (t.interval === 'year' ? 12 : 1);
  };

  // ---------------------------------------------------------------------------------------------- companies

  const rCompany = stream(1);
  const takenNames = new Set<string>();
  const companies: Company[] = [];
  const newCompany = (employees: [number, number]): Company => {
    let word = '';
    let trade = '';
    do {
      word = pick(rCompany, SYLLABLES) + pick(rCompany, SYLLABLES) + (rCompany() < 0.55 ? pick(rCompany, SYLLABLES) : '');
      trade = pick(rCompany, TRADES);
    } while (takenNames.has(`${word} ${trade}`));
    takenNames.add(`${word} ${trade}`);
    // Sizes lean towards the low end of the range.
    const spread = rCompany() * rCompany();
    const company: Company = {
      name: `${capital(word)} ${trade}`,
      domain: `${word}-${trade.toLowerCase()}.example`,
      country: weighted(rCompany, COUNTRIES, (c) => c.weight),
      industry: pick(rCompany, INDUSTRIES),
      employees: employees[0] + Math.floor(spread * (employees[1] - employees[0])),
      freeMail: false,
      accounts: [],
      customers: [],
    };
    companies.push(company);
    return company;
  };
  const person = (random: () => number): string => `${LETTERS[Math.floor(random() * 23)]}.${pick(random, SYLLABLES)}${pick(random, SYLLABLES)}`;

  // ---------------------------------------------------------------------------------------------- billing customers

  const rBilling = stream(2);
  const customers: Customer[] = [];
  const subs: Subscription[] = [];
  let eventCount = 0;

  const customerRow = (c: Customer, updatedAt: string): Value[] => [
    c.id, c.name, c.email, c.company.country.code, c.createdAt, c.workspaceHidden ? null : c.workspace, c.signupSource,
    c.paymentMethod === '' ? null : c.paymentMethod, updatedAt,
  ];

  const newCustomer = (company: Company, createdAt: string, signupSource: string, terms: Terms, options: { name?: string; email?: string; test?: boolean } = {}): Customer => {
    const legal = rBilling() < 0.4 ? ` ${company.country.legal}` : '';
    const mailbox = company.freeMail ? `${company.domain.split('-')[0]}.${pick(rBilling, ROLES)}@${pick(rBilling, FREE_MAIL)}` : `${rBilling() < 0.6 ? pick(rBilling, BILLING_ROLES) : person(rBilling)}@${company.domain}`;
    const customer = {
      id: newId(rBilling, 'cus_', 10),
      company,
      name: options.name ?? `${company.name}${legal}`,
      email: options.email ?? mailbox,
      workspace: newId(rBilling, 'ws_', 8),
      workspaceHidden: options.test !== true && rBilling() < 0.04,
      signupSource,
      paymentMethod: '',
      createdAt,
      test: options.test === true,
      versions: [],
      seed: Math.floor(rBilling() * 1000000),
      engaged: true,
      usesMobile: rBilling() < 0.62,
      mobileOutage: null,
      firstSeen: dayOf(createdAt),
      lastSeen: end,
    } as unknown as Customer;
    const sub: Subscription = { ...terms, id: newId(rBilling, 'sub_', 10), customer, events: [], live: true, touched: -1, refunded: false, cameBack: false };
    customer.sub = sub;
    customer.versions.push([dayOf(createdAt), customerRow(customer, createdAt)]);
    company.customers.push(customer);
    customers.push(customer);
    subs.push(sub);
    return customer;
  };

  const emit = (sub: Subscription, type: string, effective: string, options: { created?: string; reason?: Reason } = {}): BillingEvent => {
    eventCount += 1;
    const event: BillingEvent = {
      id: `evt_${pad(eventCount, 7)}`,
      sub,
      type,
      effective,
      created: options.created ?? effective,
      terms: { plan: sub.plan, interval: sub.interval, seats: sub.seats, unit: sub.unit, discount: sub.discount, discountEnds: sub.discountEnds },
      reason: type === 'cancelled' ? (options.reason ?? '') : null,
    };
    sub.events.push(event);
    return event;
  };

  /** The first payment: the customer picks how to pay, and the paid periods start. */
  const startPaying = (sub: Subscription, day: string, method: string, created?: string): void => {
    sub.startDay = day;
    sub.anchorDay = day;
    sub.bookedDay = created === undefined ? day : dayOf(created);
    const at = stamp(rBilling, day);
    emit(sub, 'subscription_started', at, created === undefined ? {} : { created });
    sub.customer.paymentMethod = method;
    const seen = created ?? at;
    sub.customer.versions.push([dayOf(seen), customerRow(sub.customer, seen)]);
  };

  // ---------------------------------------------------------------------------------------------- the CRM

  const rCrm = stream(3);
  const accounts: Account[] = [];
  const deals: Deal[] = [];
  let accountCount = 0;
  let dealCount = 0;

  const accountRow = (a: Account, modifiedAt: string): Value[] => [a.id, a.name, a.website, a.industry, a.employees, a.country, a.billingId, a.createdDay, modifiedAt];

  const website = (company: Company): string => {
    const roll = rCrm();
    if (roll < 0.35) return `https://www.${company.domain}/`;
    if (roll < 0.6) return `www.${company.domain}`;
    if (roll < 0.85) return company.domain;
    return `http://${company.domain}/contact`;
  };

  /** The company's name as a rep might type it. Every form comes back to the same name once tidied. */
  const repName = (company: Company): string => {
    const roll = rCrm();
    if (roll < 0.45) return company.name;
    if (roll < 0.6) return `${company.name} ${company.country.legal}`;
    if (roll < 0.72) return company.name.toUpperCase();
    if (roll < 0.82) return `The ${company.name}`;
    if (roll < 0.92) return `${company.name}, ${company.country.legal}.`;
    return `${company.name} `;
  };

  const newAccount = (company: Company, createdDay: string, options: { name?: string; noWebsite?: boolean } = {}): Account => {
    accountCount += 1;
    const account: Account = {
      id: `ACC-${pad(accountCount, 5)}`,
      company,
      name: options.name ?? repName(company),
      website: options.noWebsite === true || rCrm() < 0.12 ? null : website(company),
      industry: rCrm() < 0.12 ? null : company.industry,
      employees: rCrm() < 0.1 ? null : company.employees,
      country: rCrm() < 0.8 ? company.country.code : company.country.name,
      billingId: null,
      createdDay,
      versions: [],
    };
    account.versions.push([createdDay, accountRow(account, stamp(rCrm, createdDay))]);
    company.accounts.push(account);
    accounts.push(account);
    return account;
  };

  /** Customers whose CRM account will never carry a billing id that works. Finance's matching tab covers some. */
  const noBillingId: Customer[] = [];
  /** The CRM learns the customer's billing id, or does not. */
  const linkAccount = (account: Account, customer: Customer, day: string): void => {
    const roll = rCrm();
    if (roll >= 0.7) {
      noBillingId.push(customer);
      return;
    }
    // About one id in a hundred is typed wrong: two characters swapped.
    let id = customer.id;
    if (roll < 0.008) {
      id = `${id.slice(0, 6)}${id[7]}${id[6]}${id.slice(8)}`;
      if (id === customer.id) id = `${id.slice(0, -1)}x`;
      noBillingId.push(customer);
    }
    account.billingId = id;
    const when = day > end ? end : day;
    account.versions.push([when, accountRow(account, stamp(rCrm, when))]);
  };

  const newDeal = (account: string, type: Deal['type'], source: string, rep: string, createdDay: string, closeDay: string | null, outcome: Deal['outcome'], amount: number | null): Deal => {
    dealCount += 1;
    const deal: Deal = {
      id: `OPP-${pad(dealCount, 6)}`,
      account,
      type,
      source,
      rep,
      createdDay,
      closeDay,
      outcome,
      amount: amount === null || rCrm() < 0.09 ? null : amount,
      reached: outcome === 'won' ? 4 : between(rCrm, 1, 4),
      amountLate: rCrm() < 0.3 && closeDay !== null && closeDay <= today,
      versions: [],
    };
    deals.push(deal);
    return deal;
  };

  const rep = (): string => weighted(rCrm, REPS.map((name, i) => ({ name, weight: REP_WEIGHTS[i] })), (r) => r.weight).name;

  /** A day in the range that is not a weekend. */
  const workDay = (random: () => number, from: string, to: string): string => {
    for (let tries = 0; tries < 20; tries++) {
      const day = addDays(from, between(random, 0, diffDays(from, to)));
      if (weekday(day) < 5) return day;
    }
    return from;
  };

  /** What a deal for this many seats is worth in a year. */
  const yearValue = (plan: PlanCode, seats: number, unit: number, discount: number): number => Math.round((seats * unit * (100 - discount)) / 100);

  /** A new-business deal that closes on a day: the prospect, its account, and, if it is won, the contract. */
  const newBusiness = (source: string, outcome: 'won' | 'lost', closeDay: string, owner: string, createdDay?: string): void => {
    const enterprise = rCrm() < (source === 'Outbound' ? 0.04 : 0.13);
    const company = newCompany(enterprise ? [400, 4000] : [60, 900]);
    const cycle = outcome === 'won' ? between(rCrm, 35, 100) : between(rCrm, 25, 110);
    let created = createdDay ?? addDays(closeDay, -cycle);
    if (created < start) created = start;
    const known = addDays(created, -between(rCrm, 0, 12));
    const account = newAccount(company, known < start ? start : known);
    const plan: PlanCode = enterprise ? 'enterprise' : 'factory';
    const seats = enterprise ? between(rCrm, 28, 70) : 8 + Math.floor((rCrm() + rCrm()) * 5);
    const unit = enterprise ? 12 * between(rCrm, 42, 58) : 828;
    const discount = rCrm() < 0.35 ? pick(rCrm, [10, 15]) : 0;
    const value = yearValue(plan, seats, unit, discount);
    // A rep rounds what he types; a lost deal was usually pitched a little higher.
    const typed = outcome === 'won' ? Math.round(value / 100) * 100 : Math.round((value * between(rCrm, 100, 150)) / 10000) * 100;
    // A lost deal now and then points at an account that has since been deleted from the CRM.
    const orphan = outcome === 'lost' && rCrm() < 0.012;
    if (orphan) accountCount += 1;
    newDeal(orphan ? `ACC-${pad(accountCount, 5)}` : account.id, 'New business', source, owner, created, closeDay, outcome, typed);
    if (outcome !== 'won') return;

    const startDay = billable(addDays(closeDay, between(rCrm, 3, 10)));
    if (startDay > end) return;
    const terms: Terms = { plan, interval: 'year', seats, unit, discount, discountEnds: discount > 0 ? addPeriods(startDay, 'month', 12) : null };
    const customer = newCustomer(company, stamp(rBilling, closeDay), 'sales', terms);
    // Contracts signed late in a month are often typed into billing early in the next one.
    const late = dom(startDay) >= 20 && rBilling() < 0.6 ? stamp(rBilling, addDays(endOf(startDay, 'month'), between(rBilling, 5, 9))) : undefined;
    startPaying(customer.sub, startDay, rBilling() < 0.8 ? 'invoice' : 'card', late !== undefined && dayOf(late) <= end ? late : undefined);
    linkAccount(account, customer, addDays(startDay, between(rCrm, 1, 20)));
  };

  // Deals from every source but outbound, a quarter at a time, then the two months after the last whole quarter.
  const SHARES = [42, 21, 19, 18];
  const split = (total: number): number[] => {
    const exact = SHARES.map((share) => (total * share) / 100);
    const out = exact.map((x) => Math.floor(x));
    let left = total - out.reduce((a, b) => a + b, 0);
    const order = exact.map((x, i) => ({ i, rest: x - Math.floor(x) })).sort((a, b) => b.rest - a.rest || a.i - b.i);
    for (let k = 0; left > 0; k++, left--) out[order[k % order.length].i] += 1;
    return out;
  };
  const quarterStart = (q: number): string => addPeriods(firstMonth, 'quarter', q);
  const specFor = (q: number): DealSpec => {
    const won = split(size.won[q] - size.expansionWon[q]);
    const wonMore = split(size.expansionWon[q]);
    const lost = size.closed[q] - size.won[q];
    const lostMore = q < 2 ? 0 : Math.round(lost * 0.2);
    const lostNew = split(lost - lostMore);
    const lostOld = split(lostMore);
    const spec: DealSpec = { won: {}, lost: {} };
    SOURCES.forEach((source, i) => {
      spec.won[source] = [won[i], wonMore[i]];
      spec.lost[source] = [lostNew[i], lostOld[i]];
    });
    return spec;
  };
  /** Expansion deals wait for the month they close in, when it is known who the customers are. */
  const expansions: { month: number; day: string; source: string; outcome: 'won' | 'lost' }[] = [];
  const runSpec = (spec: DealSpec, from: string, to: string): void => {
    for (const source of SOURCES) {
      for (const outcome of ['won', 'lost'] as const) {
        const [fresh, more] = spec[outcome][source];
        for (let i = 0; i < fresh; i++) newBusiness(source, outcome, workDay(rCrm, from, to), rep());
        for (let i = 0; i < more; i++) {
          const day = workDay(rCrm, from, to);
          expansions.push({ month: monthOf(day), day, source, outcome });
        }
      }
    }
  };
  for (let q = 0; q < size.closed.length; q++) {
    const from = quarterStart(q);
    runSpec(specFor(q), from, endOf(from, 'quarter'));
    // The little outbound there was before the hires went through whoever had time.
    for (let i = 0; i < size.outboundClosed[q]; i++) {
      newBusiness('Outbound', i < size.outboundWon[q] ? 'won' : 'lost', workDay(rCrm, from, endOf(from, 'quarter')), REPS[2 + (i % 2)]);
    }
  }
  for (const [key, spec] of Object.entries(size.deals)) {
    const from = key.includes('Q') ? quarterStart((Number(key.slice(0, 4)) - Number(firstMonth.slice(0, 4))) * 4 + Number(key.slice(6)) - 1) : `${key}-01`;
    const to = key.includes('Q') ? endOf(from, 'quarter') : endOf(from, 'month');
    runSpec(spec, from, to > end ? end : to);
  }

  // Outbound once the two reps had started: each month's deals, and the month each one ends in.
  let outboundTurn = 0;
  let lostTurn = 0;
  for (const cohort of size.outbound) {
    const m = monthOfKey(cohort.month);
    const from = monthStart(m) < OUTBOUND_START ? OUTBOUND_START : monthStart(m);
    const ends = cohort.ends.flatMap((e) => Array.from({ length: e.count }, () => e));
    for (let i = 0; i < cohort.created; i++) {
      const ending = ends[i];
      // The two hires take turns, and after their first month one deal in five that goes on to be lost is
      // worked by one of the reps who used to do outbound. Lost and not lost are dealt out separately, so
      // neither hire ends up with the bad run to themselves.
      let owner: string;
      if (ending?.outcome !== 'lost') {
        owner = OUTBOUND_REPS[outboundTurn++ % OUTBOUND_REPS.length];
      } else if (m === monthOf(OUTBOUND_START)) {
        owner = OUTBOUND_REPS[lostTurn++ % OUTBOUND_REPS.length];
      } else {
        const turn = lostTurn++ % 5;
        owner = turn === 2 ? REPS[2 + (Math.floor(lostTurn / 5) % 2)] : OUTBOUND_REPS[turn % 3 === 0 ? 0 : 1];
      }
      // Created early enough in the month to end when it should.
      const created = workDay(rCrm, from, addDays(monthLast(m), ending !== undefined && monthOfKey(ending.month) === m + 1 ? -6 : 0));
      if (created > end) continue;
      if (ending === undefined) {
        const company = newCompany([60, 900]);
        const account = newAccount(company, created);
        newDeal(account.id, 'New business', 'Outbound', owner, created, null, 'open', 100 * between(rCrm, 90, 260));
        continue;
      }
      const endMonth = monthOfKey(ending.month);
      let earliest = addDays(created, 18);
      if (earliest < monthStart(endMonth)) earliest = monthStart(endMonth);
      const latest = monthLast(endMonth) > end ? end : monthLast(endMonth);
      newBusiness('Outbound', ending.outcome, earliest > latest ? latest : workDay(rCrm, earliest, latest), owner, created);
    }
  }

  // ---------------------------------------------------------------------------------------------- trials

  const rTrial = stream(4);
  const selfServeCompany = (plan: PlanCode): Company => {
    const company = newCompany(plan === 'starter' ? [8, 90] : [20, 420]);
    company.freeMail = rTrial() < 0.12;
    return company;
  };
  let conversions = 0;
  for (let m = 0; m <= lastMonth; m++) {
    const wanted = Math.round(size.trials[0] + size.trials[1] * m);
    for (let i = 0; i < wanted; i++) {
      const day = addDays(monthStart(m), between(rTrial, 0, diffDays(monthStart(m), monthLast(m))));
      if (day > end || day < start) continue;
      const plan: PlanCode = rTrial() < 0.68 ? 'crew' : 'starter';
      const company = selfServeCompany(plan);
      const source = weighted(rTrial, [['website_trial', 62], ['marketplace', 16], ['referral', 22]] as [string, number][], (s) => s[1])[0];
      const seats = plan === 'crew' ? 4 + Math.floor((rTrial() + rTrial()) * 4.3) : between(rTrial, 2, 6);
      const terms: Terms = { plan, interval: 'month', seats, unit: listPrice(plan, 'month', day), discount: 0, discountEnds: null };
      const customer = newCustomer(company, stamp(rTrial, day), source, terms);
      const sub = customer.sub;
      emit(sub, 'trial_started', customer.createdAt);
      customer.engaged = rTrial() < 0.4;
      const converts = rTrial() < (customer.engaged ? 0.52 : 0.055);
      const expiry = addDays(day, 14);
      const how = rTrial();
      let paid: string | undefined;
      if (converts) paid = how < 0.7 ? addDays(day, between(rTrial, 4, 14)) : how < 0.92 ? addDays(expiry, between(rTrial, 1, 28)) : addDays(expiry, between(rTrial, 31, 75));
      if (paid !== undefined) paid = billable(paid);
      if (paid === undefined || paid > expiry) {
        if (expiry <= end) emit(sub, 'trial_expired', `${expiry} 00:05:00`);
      }
      customer.lastSeen = addDays(expiry, customer.engaged ? between(rTrial, 0, 8) : between(rTrial, -12, -8));
      if (paid === undefined || paid > end) continue;

      // The terms they pay on: some take the year, and one in four signed up on a three-month offer.
      conversions += 1;
      sub.interval = rTrial() < (plan === 'crew' ? 0.12 : 0.15) ? 'year' : 'month';
      sub.unit = listPrice(plan, sub.interval, paid);
      if (sub.interval === 'month' && rTrial() < 0.25) {
        sub.discount = 20;
        sub.discountEnds = addPeriods(paid, 'month', 3);
      }
      startPaying(sub, paid, rTrial() < 0.88 ? 'card' : 'direct_debit');
      customer.lastSeen = end;
      // A full refund in the first days undoes the sale.
      if (conversions % size.refundedInDays === 0) {
        const back = addDays(paid, between(rTrial, 2, 9));
        if (back <= end) {
          sub.refunded = true;
          sub.live = false;
          sub.cancelDay = back;
          emit(sub, 'cancelled', stamp(rTrial, back), { reason: NO });
          customer.lastSeen = back;
        }
      }
      // Marketing copies every paying company into the CRM.
      const account = newAccount(company, paid);
      linkAccount(account, customer, paid);
    }
  }

  // ---------------------------------------------------------------------------------------------- internal test accounts

  const rTest = stream(5);
  const tarnbeck: Company = { name: 'Tarnbeck', domain: OWN_DOMAIN, country: COUNTRIES[0], industry: '', employees: 48, freeMail: false, accounts: [], customers: [] };
  for (let i = 0; i < size.testAccounts; i++) {
    const day = addDays(start, between(rTest, 20, diffDays(start, today) - 60));
    const plan: PlanCode = i % 3 === 0 ? 'factory' : 'crew';
    const interval: Interval = plan === 'factory' ? 'year' : 'month';
    const terms: Terms = { plan, interval, seats: between(rTest, 3, 10), unit: listPrice(plan, interval, day), discount: 0, discountEnds: null };
    // Most carry QA or Demo in the name. A few are only given away by the address, and a few only by the name.
    const kind = i % 6;
    const label = `${TEST_NAMES[i % TEST_NAMES.length]} ${Math.floor(i / TEST_NAMES.length) + 1}`;
    const name = kind === 4 ? `${capital(pick(rTest, SYLLABLES) + pick(rTest, SYLLABLES))} Assembly` : label;
    const email = kind === 5 ? `tarnbeck.demo${i}@${FREE_MAIL[0]}` : `qa+${i + 1}@${OWN_DOMAIN}`;
    const customer = newCustomer(tarnbeck, stamp(rTest, day), 'website_trial', terms, { name, email, test: true });
    customer.paymentMethod = 'card';
    customer.versions[0][1] = customerRow(customer, customer.createdAt);
    customer.sub.startDay = day;
    customer.sub.anchorDay = day;
    emit(customer.sub, 'subscription_started', customer.createdAt);
    if (i < size.testCancelled) {
      const gone = addDays(day, between(rTest, 40, 200));
      customer.sub.live = false;
      customer.sub.cancelDay = gone;
      emit(customer.sub, 'cancelled', stamp(rTest, gone), { reason: NO });
      customer.lastSeen = gone;
    }
  }

  // ---------------------------------------------------------------------------------------------- month by month

  const rMonth = stream(6);
  const segment = (sub: Subscription): string => `${sub.plan}-${sub.interval}`;
  const renewsIn = (sub: Subscription, m: number): boolean => {
    if (sub.interval !== 'year' || sub.anchorDay === undefined) return false;
    const first = monthOf(sub.anchorDay);
    return m > first && (m - first) % 12 === 0;
  };
  const TARGET_SEATS: Record<string, number> = { 'crew-month': 8, 'starter-month': 4, 'crew-year': 9, 'starter-year': 4, 'factory-year': 15, 'enterprise-year': 50 };
  const CHURN: Record<string, number> = { 'starter-month': 0.05, 'crew-month': 0.029, 'starter-year': 0.25, 'crew-year': 0.13, 'factory-year': 0.055, 'enterprise-year': 0.04 };
  const GROW: Record<string, number> = { 'starter-month': 0.014, 'crew-month': 0.029, 'starter-year': 0.008, 'crew-year': 0.019, 'factory-year': 0.041, 'enterprise-year': 0.032 };
  const SHRINK: Record<string, number> = { 'starter-month': 0.004, 'crew-month': 0.005, 'starter-year': 0.002, 'crew-year': 0.004, 'factory-year': 0.006, 'enterprise-year': 0.004 };
  const reasonFor = (yearly: boolean): Reason => {
    const roll = rMonth();
    if (roll < 0.2) return NO;
    if (yearly) return roll < 0.68 ? NR : roll < 0.8 ? ST : roll < 0.92 ? SC : MF;
    return roll < 0.36 ? TE : roll < 0.54 ? MF : roll < 0.74 ? ST : roll < 0.84 ? SC : PF;
  };

  // How much of the revenue of a year before is still there is steered, not left to chance: who leaves
  // decides it, and the months around the price rise pick long-standing or new customers to follow this path.
  // Up to September the share stays at or above the figure; from October it ends at or below it.
  const KEPT: Record<string, [number, 'at least' | 'at most']> = {
    '2026-04': [0.862, 'at least'], '2026-05': [0.856, 'at least'], '2026-06': [0.85, 'at least'], '2026-07': [0.835, 'at least'],
    '2026-08': [0.822, 'at least'], '2026-09': [0.81, 'at least'], '2026-10': [0.791, 'at most'], '2026-11': [0.784, 'at most'],
  };
  // The same with seats added counted in. Extra seats go to long-standing customers while it is below the figure.
  const KEPT_WITH_GROWTH: Record<string, number> = {
    '2026-01': 1.03, '2026-02': 1.03, '2026-03': 1.03, '2026-04': 1.03, '2026-05': 1.03, '2026-06': 1.03, '2026-07': 1.07, '2026-08': 1.055,
    '2026-09': 1.04, '2026-10': 1.03, '2026-11': 1.03,
  };
  /** What each company was paying at the end of each month so far. */
  const monthEnds: Map<Company, number>[] = [];
  const worth = (sub: Subscription, day: string): number => (sub.live && !sub.refunded && !sub.customer.test && sub.bookedDay !== undefined && sub.bookedDay <= day ? round2(monthly(sub, day)) : 0);
  const payingAt = (company: Company, day: string): number => company.customers.reduce((sum, c) => sum + worth(c.sub, day), 0);

  for (let m = 0; m <= lastMonth; m++) {
    const first = monthStart(m);
    const last = monthLast(m) > end ? end : monthLast(m);
    const key = monthKey(m);
    const lastDom = dom(monthLast(m));
    const inPlay = (): Subscription[] => subs.filter((s) => s.live && !s.customer.test && s.startDay !== undefined && s.startDay < first && s.touched < m);
    const bySegment = (name: string): Subscription[] => inPlay().filter((s) => segment(s) === name);
    const someDay = (): string => {
      const day = inMonth(m, between(rMonth, 1, lastDom));
      return day > end ? end : day;
    };
    const yearAgo = addPeriods(first, 'month', -12);
    const recent = addPeriods(first, 'month', -8);
    /** Whether the subscription is of the wanted age: paying a year or more, under a year, or under eight months. */
    const aged = (s: Subscription, who: 'old' | 'young' | 'new'): boolean => (who === 'old' ? (s.startDay as string) <= yearAgo : who === 'young' ? (s.startDay as string) > yearAgo : (s.startDay as string) > recent);
    /** How far a subscription is from the usual size, in seats. One on an opening offer counts as further off. */
    const gap = (s: Subscription, usual: number): number => Math.abs(s.seats - usual) + (s.discount > 0 && (s.discountEnds === null || s.discountEnds > first) ? 3 : 0);
    /**
     * Takes n from the list: the nearest to a usual size when one is given, anyone otherwise. With an age
     * asked for, most of those taken are of that age, as long as they last.
     */
    const take = (list: Subscription[], n: number, usual?: number, who?: 'old' | 'young' | 'new'): Subscription[] => {
      const mixed = shuffled(rMonth, list);
      if (usual !== undefined) mixed.sort((a, b) => gap(a, usual) - gap(b, usual));
      if (who === undefined) return mixed.slice(0, n);
      const wanted = mixed.filter((s) => aged(s, who));
      const others = mixed.filter((s) => !aged(s, who));
      const out: Subscription[] = [];
      while (out.length < n && wanted.length + others.length > 0) {
        const from = (rMonth() < 0.85 && wanted.length > 0) || others.length === 0 ? wanted : others;
        out.push(from.shift() as Subscription);
      }
      return out;
    };

    // Where retention stands this month, against the month end a year before.
    const was = m >= 12 ? monthEnds[m - 12] : undefined;
    let base = 0;
    if (was !== undefined) for (const then of was.values()) base += then;
    const kept = (): number => {
      let total = 0;
      if (was !== undefined) for (const [company, then] of was) total += Math.min(then, payingAt(company, last));
      return total;
    };
    /** What retained revenue loses if this subscription drops to paying `after` a month. */
    const held = (sub: Subscription, after: number): number => {
      const then = was?.get(sub.customer.company) ?? 0;
      if (then === 0) return 0;
      const now = payingAt(sub.customer.company, last);
      return Math.min(then, now) - Math.min(then, now - worth(sub, last) + after);
    };
    /**
     * Picks n from the list, nearest the usual size first, choosing between long-standing customers and newer
     * ones so that retained revenue follows the month's figure. Those who cost retention something come first
     * in what is returned.
     */
    const steered = (list: Subscription[], n: number, usual: number, after: (s: Subscription) => number): Subscription[] => {
      const plan = KEPT[key];
      if (plan === undefined || was === undefined || base === 0) return take(list, n, usual, 'new');
      const [target, mode] = plan;
      const ranked = shuffled(rMonth, list).sort((a, b) => gap(a, usual) - gap(b, usual));
      let standing = kept();
      const costly: Subscription[] = [];
      const free: Subscription[] = [];
      for (let k = 0; k < n && ranked.length > 0; k++) {
        const fits = (s: Subscription): boolean => held(s, after(s)) > 0 && (mode === 'at most' || (standing - held(s, after(s))) / base >= target);
        const wantCostly = mode === 'at most' ? standing / base > target : true;
        let at = wantCostly ? ranked.findIndex(fits) : -1;
        if (at === -1) at = ranked.findIndex((s) => held(s, after(s)) === 0);
        if (at === -1) at = 0;
        const [sub] = ranked.splice(at, 1);
        const cost = held(sub, after(sub));
        if (cost > 0) costly.push(sub);
        else free.push(sub);
        standing -= cost;
      }
      return [...costly, ...free];
    };

    /** Ends a subscription in this month, on the day its paid period runs out. */
    const cancel = (sub: Subscription, reason: Reason): void => {
      const due = inMonth(m, dom(sub.anchorDay as string));
      if (due > end) return;
      sub.touched = m;
      if (reason === PF) {
        const gone = addDays(due, 10) > last ? last : addDays(due, 10);
        emit(sub, 'past_due', `${due} 03:${pad(between(rMonth, 0, 59), 2)}:00`);
        emit(sub, 'cancelled', `${gone} 03:${pad(between(rMonth, 0, 59), 2)}:00`, { reason });
        sub.cancelDay = gone;
      } else {
        // Most say so some days ahead; the subscription runs to the end of what was paid for.
        if (rMonth() < 0.7) {
          const told = addDays(due, -between(rMonth, 2, 24));
          if (told > (sub.startDay as string)) emit(sub, 'cancel_scheduled', stamp(rMonth, told));
        }
        emit(sub, 'cancelled', `${due} 00:${pad(between(rMonth, 10, 59), 2)}:00`, { reason });
        sub.cancelDay = due;
      }
      sub.live = false;
      sub.customer.lastSeen = addDays(sub.cancelDay, between(rMonth, 0, 6));
    };
    /** The cancellations of one plan and term this month: written out around the price rise, by rate before. */
    const cancellations = (name: string): void => {
      const planted = size.cancels[name]?.[key];
      const yearly = name.endsWith('year');
      // In the planted months a cancellation is a whole company leaving, so one with a second site is passed over.
      const pool = bySegment(name).filter((s) => (yearly ? renewsIn(s, m) : true) && (planted === undefined || s.customer.company.customers.length === 1));
      let reasons: Reason[];
      if (planted !== undefined) reasons = planted;
      else if (yearly) reasons = pool.filter(() => rMonth() < CHURN[name]).map(() => reasonFor(true));
      else reasons = Array.from({ length: roughly(rMonth, pool.length * CHURN[name]) }, () => reasonFor(false));
      const failed = reasons.filter((r) => r === PF);
      // A failed payment takes ten days to end in a cancellation, so it needs a billing day early in the month.
      const early = pool.filter((s) => dom(s.anchorDay as string) <= 17);
      const usual = planted !== undefined ? TARGET_SEATS[name] : undefined;
      const unpaid = take(failed.length > 0 && early.length >= failed.length ? early : pool, failed.length, usual, 'new');
      const others = pool.filter((s) => !unpaid.includes(s));
      const rest = reasons.filter((r) => r !== PF);
      // Those who had paid the old price longest are the ones who leave over the new one.
      const order: Reason[] = [TE, NO, ST, MF, SC, NR];
      const leaving = planted !== undefined && name === 'crew-month' ? steered(others, rest.length, usual as number, () => 0) : take(others, rest.length, usual, 'new');
      const sorted = planted !== undefined ? [...rest].sort((a, b) => order.indexOf(a) - order.indexOf(b)) : rest;
      unpaid.forEach((sub) => cancel(sub, PF));
      leaving.forEach((sub, i) => cancel(sub, sorted[i]));
    };

    // The Crew price rise. Monthly billing moves on the day; yearly billing moves when it next renews.
    if (first === PRICE_RISE) {
      for (const sub of subs) {
        if (sub.live && sub.plan === 'crew' && sub.interval === 'month' && sub.startDay !== undefined && sub.startDay < first && sub.unit < 49) {
          sub.unit = 49;
          emit(sub, 'price_changed', `${first} 00:00:${pad(between(rMonth, 0, 59), 2)}`);
        }
      }
    }

    // Everyone but Crew on monthly billing. Those come last, once the rest of the month is known.
    for (const name of Object.keys(CHURN)) if (name !== 'crew-month') cancellations(name);

    // Now and then somebody schedules a cancellation and thinks better of it.
    if (rMonth() < (scale === 'full' ? 0.9 : 0.3)) {
      const [sub] = take(bySegment('crew-month'), 1);
      if (sub !== undefined) {
        const day = someDay();
        if (day > (sub.startDay as string)) emit(sub, 'cancel_scheduled', stamp(rMonth, day));
        sub.touched = m;
      }
    }

    // Crew to Starter.
    const smaller = (s: Subscription): number => Math.min(s.seats, 5) * 19;
    const down = size.stepDowns[key] !== undefined ? steered(bySegment('crew-month'), size.stepDowns[key], 8, smaller) : take(bySegment('crew-month'), roughly(rMonth, bySegment('crew-month').length * 0.0025));
    for (const sub of down) {
      const day = someDay();
      sub.plan = 'starter';
      sub.seats = Math.min(sub.seats, 5);
      sub.unit = listPrice('starter', 'month', day);
      sub.touched = m;
      emit(sub, 'plan_changed', stamp(rMonth, day));
    }
    // Starter to Crew.
    for (const sub of take(bySegment('starter-month'), roughly(rMonth, bySegment('starter-month').length * 0.012))) {
      const day = someDay();
      sub.plan = 'crew';
      sub.seats += between(rMonth, 1, 2);
      sub.unit = listPrice('crew', 'month', day);
      sub.touched = m;
      emit(sub, 'plan_changed', stamp(rMonth, day));
    }

    // Seats added and seats handed back. Some are typed in days late, after the month has been reported.
    for (const name of Object.keys(GROW)) {
      const pool = bySegment(name);
      let growing: 'old' | 'young' | undefined;
      if (KEPT_WITH_GROWTH[key] !== undefined && was !== undefined && base > 0) {
        let now = 0;
        for (const company of was.keys()) now += payingAt(company, last);
        growing = now / base < KEPT_WITH_GROWTH[key] ? 'old' : 'young';
      }
      // While it is below the figure, one more customer than usual on the two biggest plans adds seats.
      const push = growing === 'old' && (name === 'crew-month' || name === 'factory-year') ? 1 : 0;
      const more = take(pool, roughly(rMonth, pool.length * GROW[name]) + push, undefined, growing);
      const fewer = take(pool.filter((s) => !more.includes(s) && s.seats > 2), roughly(rMonth, pool.length * SHRINK[name]), undefined, 'new');
      for (const sub of [...more, ...fewer]) {
        const up = more.includes(sub);
        const step = name.startsWith('enterprise') ? between(rMonth, 5, 14) : name.startsWith('factory') ? between(rMonth, 2, 6) : name.startsWith('crew') ? between(rMonth, 1, 3) : 1;
        // A contract that billing has not been told about yet cannot have its seats changed there.
        const unrecorded = (sub.bookedDay as string) >= first;
        const change = (effective: string, created?: string): void => {
          if (!unrecorded) emit(sub, 'seats_changed', effective, created === undefined ? {} : { created });
        };
        if (!unrecorded) sub.seats = up ? sub.seats + step : Math.max(1, sub.seats - Math.min(step, sub.seats - 1));
        sub.touched = m;
        const billDay = dom(sub.anchorDay as string);
        const lateOk = m > 0 && rMonth() < 0.2 && (sub.interval === 'year' ? !renewsIn(sub, m) && !renewsIn(sub, m - 1) : billDay >= 12) && (sub.startDay as string) < monthStart(m - 1);
        if (lateOk) {
          // It took effect late last month and was typed in during the first days of this one.
          const effective = inMonth(m - 1, between(rMonth, Math.max(billDay + 1, 21), 28));
          const typed = inMonth(m, between(rMonth, 5, Math.min(billDay - 1, 10)));
          if (typed <= end) {
            change(stamp(rMonth, effective), stamp(rMonth, typed));
            continue;
          }
        }
        // Not on the billing day itself, so the change always raises its own adjustment.
        let day = someDay();
        if (dom(day) === billDay) day = dom(day) < lastDom ? addDays(day, 1) : addDays(day, -1);
        change(stamp(rMonth, day > end ? end : day));
      }
    }

    // Expansion deals closing this month: more seats for a contract customer, or a Crew customer moving to Factory.
    for (const deal of expansions.filter((e) => e.month === m)) {
      const crew = bySegment('crew-month').filter((s) => !s.customer.company.freeMail && (s.startDay as string) < addDays(first, -90) && s.customer.company.accounts.length > 0);
      const contract = inPlay().filter((s) => s.interval === 'year' && s.plan !== 'starter' && s.plan !== 'crew' && (s.startDay as string) < addDays(first, -120) && !renewsIn(s, m));
      const moveUp = (rMonth() < 0.4 || contract.length === 0) && crew.length > 0;
      const [sub] = take(moveUp ? crew : contract, 1);
      if (sub === undefined) continue;
      const company = sub.customer.company;
      const account = company.accounts[0] ?? newAccount(company, deal.day);
      const opened = addDays(deal.day, -between(rMonth, 20, 70));
      const added = moveUp ? between(rMonth, 0, 2) : Math.max(2, Math.round((sub.seats * between(rMonth, 20, 40)) / 100));
      const value = moveUp ? yearValue('factory', sub.seats + added, 828, 0) - sub.seats * sub.unit * 12 : yearValue(sub.plan, added, sub.unit, 0);
      newDeal(account.id, 'Expansion', deal.source, rep(), opened < start ? start : opened, deal.day, deal.outcome, Math.round(value / 100) * 100);
      if (deal.outcome !== 'won') continue;
      // The new terms start a few days after signing, within the month.
      let day = billable(addDays(deal.day, between(rMonth, 3, 8)));
      if (day > last) day = last > inMonth(m, 28) ? inMonth(m, 28) : last;
      sub.touched = m;
      sub.seats += added;
      if (moveUp) {
        sub.plan = 'factory';
        sub.interval = 'year';
        sub.unit = 828;
        sub.discount = 0;
        sub.discountEnds = null;
        sub.anchorDay = day;
        emit(sub, 'plan_changed', stamp(rMonth, day));
      } else {
        emit(sub, 'seats_changed', stamp(rMonth, day));
      }
    }

    // Yearly Crew renewals from the price rise on move to the new yearly price.
    if (first >= PRICE_RISE) {
      for (const sub of subs) {
        if (sub.live && sub.plan === 'crew' && sub.interval === 'year' && renewsIn(sub, m) && sub.unit < 528) {
          const due = inMonth(m, dom(sub.anchorDay as string));
          if (due > end) continue;
          sub.unit = 528;
          emit(sub, 'price_changed', `${due} 00:00:${pad(between(rMonth, 0, 59), 2)}`);
        }
      }
    }

    // A few who left come back.
    if (m >= 10) {
      const gone = subs.filter((s) => !s.live && !s.customer.test && !s.refunded && !s.cameBack && s.interval === 'month' && s.cancelDay !== undefined && s.cancelDay < addDays(first, -50) && s.cancelDay > addDays(first, -240));
      for (const sub of take(gone, roughly(rMonth, size.comeBacks))) {
        const day = billable(someDay());
        if (day > end) continue;
        sub.cameBack = true;
        sub.live = true;
        sub.cancelDay = undefined;
        sub.touched = m;
        sub.unit = listPrice(sub.plan, 'month', day);
        sub.discount = 0;
        sub.discountEnds = null;
        sub.anchorDay = day;
        emit(sub, 'reactivated', stamp(rMonth, day));
        sub.customer.lastSeen = end;
      }
    }

    // A second site signs up on its own card: the same company twice in billing.
    if (size.secondSites.includes(m)) {
      const [parent] = take(bySegment('crew-month').filter((s) => !s.customer.company.freeMail && s.customer.company.customers.length === 1), 1);
      if (parent !== undefined) {
        const day = billable(someDay());
        if (day <= end) {
          const company = parent.customer.company;
          const terms: Terms = { plan: 'crew', interval: 'month', seats: between(rMonth, 3, 6), unit: listPrice('crew', 'month', day), discount: 0, discountEnds: null };
          const second = newCustomer(company, stamp(rMonth, day), 'website_trial', terms, { name: `${company.name} ${pick(rMonth, ['Plant 2', 'Site B', 'North Works'])}`, email: `${person(rMonth)}@${company.domain}` });
          second.sub.touched = m;
          startPaying(second.sub, day, 'card');
        }
      }
    }

    // Crew on monthly billing, last: who leaves is what steers retention.
    cancellations('crew-month');

    const standing = new Map<Company, number>();
    for (const company of companies) {
      const amount = payingAt(company, last);
      if (amount > 0) standing.set(company, amount);
    }
    monthEnds.push(standing);
  }

  // ---------------------------------------------------------------------------------------------- deals still open, and leads

  for (let back = 0; back < 4; back++) {
    const m = lastMonth - back;
    for (let i = 0; i < size.openDeals; i++) {
      const created = workDay(rCrm, monthStart(m), monthLast(m) > end ? end : monthLast(m));
      const company = newCompany([60, 1500]);
      const account = newAccount(company, created);
      newDeal(account.id, 'New business', pick(rCrm, SOURCES), rep(), created, null, 'open', 100 * between(rCrm, 90, 420));
    }
  }
  // Companies somebody typed in from a trade show list and never spoke to.
  for (let i = 0; i < size.leads; i++) newAccount(newCompany([40, 2000]), addDays(start, between(rCrm, 0, diffDays(start, end))));
  // The same company entered twice by two reps.
  for (const account of [...accounts]) {
    if (account.company.accounts.length === 1 && rCrm() < 0.03) {
      const day = addDays(account.createdDay, between(rCrm, 5, 200));
      if (day <= end) newAccount(account.company, day, { noWebsite: account.website === null });
    }
  }

  // Steer what was typed on unwon deals so the pipeline created in the two story quarters comes out as planned.
  for (const [key, [others, outbound]] of Object.entries(size.pipeline)) {
    const from = quarterStart((Number(key.slice(0, 4)) - Number(firstMonth.slice(0, 4))) * 4 + Number(key.slice(6)) - 1);
    const to = endOf(from, 'quarter');
    for (const [isOutbound, target] of [[false, others], [true, outbound]] as [boolean, number][]) {
      const made = deals.filter((d) => d.createdDay >= from && d.createdDay <= to && (d.source === 'Outbound') === isOutbound && d.amount !== null);
      const fixed = made.filter((d) => d.outcome === 'won');
      const loose = made.filter((d) => d.outcome !== 'won');
      const fixedSum = fixed.reduce((sum, d) => sum + (d.amount as number), 0);
      const looseSum = loose.reduce((sum, d) => sum + (d.amount as number), 0);
      if (loose.length === 0 || looseSum === 0 || target <= fixedSum) continue;
      let total = fixedSum;
      for (const deal of loose) {
        deal.amount = Math.max(500, Math.round(((deal.amount as number) * (target - fixedSum)) / looseSum / 100) * 100);
        total += deal.amount;
      }
      loose[0].amount = Math.max(500, (loose[0].amount as number) + target - total);
    }
  }

  // ---------------------------------------------------------------------------------------------- finance's matching tab

  const rMap = stream(7);
  const paying = noBillingId.filter((c) => c.company.accounts.length > 0 && c.sub.startDay !== undefined && c.sub.startDay <= end);
  // The hard cases: no billing id, no website, and a trading name nothing else can tie back.
  const hard = [...paying.filter((c) => c.signupSource === 'sales').slice(0, size.hardToMatch[0]), ...paying.filter((c) => c.signupSource !== 'sales').slice(0, size.hardToMatch[1])];
  for (const customer of hard) {
    const account = customer.company.accounts[0];
    account.name = `${capital(pick(rMap, SYLLABLES) + pick(rMap, SYLLABLES))} Holdings`;
    account.website = null;
    account.billingId = null;
    account.versions = [[account.createdDay, accountRow(account, `${account.createdDay} 09:00:00`)]];
    // Its duplicate, if it has one, would give the match away.
    for (const twin of customer.company.accounts.slice(1)) {
      twin.name = account.name;
      twin.website = null;
      twin.versions = [[twin.createdDay, accountRow(twin, `${twin.createdDay} 09:00:00`)]];
    }
  }
  const mapRows: { day: string; row: Value[] }[] = [];
  const mapNotes = ['matched by hand', 'same company, checked with sales', 'from the invoice address', 'confirmed by email', ''];
  for (const customer of shuffled(rMap, paying.filter((c) => !hard.includes(c) && (c.sub.startDay as string) <= addDays(today, -5))).slice(0, size.mapRows)) {
    const day = addDays(customer.sub.startDay as string, between(rMap, 5, 40));
    mapRows.push({ day: day > today ? today : day, row: [customer.id, customer.company.accounts[0].id, pick(rMap, mapNotes), day > today ? today : day] });
  }
  // One row was typed against a billing id that does not exist, and one twice.
  if (mapRows.length > 2) {
    mapRows.push({ day: mapRows[0].day, row: [`${String(mapRows[0].row[0]).slice(0, -2)}zz`, mapRows[1].row[1], 'check id', mapRows[0].day] });
  }
  // After the first load finance settles two of the hard cases.
  const settled = hard.slice(0, 2).map((customer): Value[] => [customer.id, customer.company.accounts[0].id, 'trading name, confirmed with the customer', MAP_CHANGE_DAY]);
  const mapAsOf = (day: string): Value[][] => [...mapRows.filter((r) => r.day <= day).map((r) => r.row), ...(day >= MAP_CHANGE_DAY ? settled : [])].sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0));

  // ---------------------------------------------------------------------------------------------- invoices

  const rInvoice = stream(8);
  const invoices: Invoice[] = [];
  let invoiceCount = 0;
  let creditCount = 0;

  const issue = (customer: Customer, sub: Subscription | null, day: string, from: string | null, to: string | null, subtotal: number, reason: string, fate: 'pays' | 'never' = 'pays'): Value[] | undefined => {
    if (day > end) return undefined;
    const credit = subtotal < 0;
    const id = credit ? `CN-${pad(++creditCount, 6)}` : `INV-${pad(++invoiceCount, 6)}`;
    const tax = round2((subtotal * customer.company.country.tax) / 100);
    const total = round2(subtotal + tax);
    const issued = stamp(rInvoice, day);
    const row = (paid: number, status: string, paidAt: string | null, updatedAt: string): Value[] => [
      id, credit ? 'credit_note' : 'invoice', customer.id, sub === null ? null : sub.id, day, from, to, money(subtotal), money(tax), money(total), money(paid), status, paidAt, reason, updatedAt,
    ];
    const versions: [string, Value[]][] = [];
    if (credit) {
      versions.push([day, row(total, 'paid', issued, issued)]);
    } else if (fate === 'never') {
      versions.push([day, row(0, 'open', null, issued)]);
      const written = addDays(day, between(rInvoice, 35, 50));
      if (written <= end) versions.push([written, row(0, 'uncollectible', null, stamp(rInvoice, written))]);
    } else if (customer.paymentMethod === 'invoice') {
      // Paid by bank transfer, some weeks after it was sent.
      versions.push([day, row(0, 'open', null, issued)]);
      const paidDay = addDays(day, between(rInvoice, 8, 45));
      if (paidDay <= end) {
        const paidAt = stamp(rInvoice, paidDay);
        versions.push([paidDay, row(total, 'paid', paidAt, paidAt)]);
      }
    } else {
      versions.push([day, row(total, 'paid', issued, issued)]);
    }
    invoices.push({ versions });
    return versions[versions.length - 1][1];
  };

  for (const sub of subs) {
    if (sub.customer.test) continue;
    const events = [...sub.events].sort((a, b) => (a.effective < b.effective ? -1 : a.effective > b.effective ? 1 : a.id < b.id ? -1 : 1));
    sub.events = events;
    const customer = sub.customer;
    let terms: Terms | undefined;
    let active = false;
    let nextBill: string | undefined;
    let periodStart = '';
    let firstInvoice: Value[] | undefined;
    const amount = (t: Terms, day: string): number => round2(monthly(t, day) * (t.interval === 'year' ? 12 : 1));
    const failedOn = new Set(events.filter((e) => e.type === 'past_due').map((e) => dayOf(e.effective)));
    const renew = (day: string): void => {
      const t = terms as Terms;
      const row = issue(customer, sub, day, day, addDays(addInterval(day, t.interval), -1), amount(t, day), 'renewal', failedOn.has(day) ? 'never' : 'pays');
      // Now and then an invoice is raised twice by mistake and the copy is voided a few days later.
      if (row !== undefined && day < addDays(today, -20) && rInvoice() < 0.005) {
        const copy = [...row];
        copy[0] = `INV-${pad(++invoiceCount, 6)}`;
        copy[10] = '0.00';
        copy[11] = 'open';
        copy[12] = null;
        copy[14] = `${day} 23:00:00`;
        const voided = [...copy];
        const when = addDays(day, between(rInvoice, 1, 4));
        voided[11] = 'void';
        voided[14] = stamp(rInvoice, when);
        invoices.push({ versions: [[day, copy], [when, voided]] });
      }
      periodStart = day;
      nextBill = addInterval(day, t.interval);
    };
    let i = 0;
    for (;;) {
      const eventDay = i < events.length ? dayOf(events[i].effective) : '9999-12-31';
      if (active && nextBill !== undefined && nextBill < eventDay && nextBill <= end) {
        renew(nextBill);
        continue;
      }
      if (i >= events.length) break;
      const before = terms;
      const wasActive = active;
      let issueDay = eventDay;
      let changed = false;
      while (i < events.length && dayOf(events[i].effective) === eventDay) {
        const event = events[i];
        terms = event.terms;
        if (event.type === 'subscription_started' || event.type === 'reactivated') active = true;
        if (event.type === 'cancelled' || event.type === 'trial_expired') active = false;
        if (event.type === 'seats_changed' || event.type === 'plan_changed') changed = true;
        if (dayOf(event.created) > issueDay) issueDay = dayOf(event.created);
        i++;
      }
      const t = terms as Terms;
      if (!wasActive && active) {
        const row = issue(customer, sub, issueDay, eventDay, addDays(addInterval(eventDay, t.interval), -1), amount(t, eventDay), 'new');
        if (firstInvoice === undefined) firstInvoice = row;
        if (t.plan === 'factory' || t.plan === 'enterprise') issue(customer, null, issueDay, null, null, 500 * between(rInvoice, 3, 12), 'one_off');
        periodStart = eventDay;
        nextBill = addInterval(eventDay, t.interval);
      } else if (wasActive && !active) {
        // A sale refunded in full within days: the credit note takes the first invoice back.
        if (sub.refunded && firstInvoice !== undefined) issue(customer, sub, eventDay, null, null, -Number(firstInvoice[7]), 'refund');
        nextBill = undefined;
      } else if (active && nextBill !== undefined) {
        if (eventDay === nextBill) {
          renew(eventDay);
        } else if (changed && before !== undefined) {
          if (before.interval !== t.interval) {
            // Monthly to a yearly contract: the unused days come back and a full year is invoiced.
            const left = diffDays(eventDay, nextBill) / diffDays(periodStart, nextBill);
            issue(customer, sub, issueDay, eventDay, addDays(nextBill, -1), -round2(amount(before, eventDay) * left), 'proration');
            issue(customer, sub, issueDay, eventDay, addDays(addInterval(eventDay, t.interval), -1), amount(t, eventDay), 'new');
            periodStart = eventDay;
            nextBill = addInterval(eventDay, t.interval);
          } else {
            // A change part way through a paid period: a credit for the old terms and a charge for the new.
            const left = diffDays(eventDay, nextBill) / diffDays(periodStart, nextBill);
            issue(customer, sub, issueDay, eventDay, addDays(nextBill, -1), -round2(amount(before, eventDay) * left), 'proration');
            issue(customer, sub, issueDay, eventDay, addDays(nextBill, -1), round2(amount(t, eventDay) * left), 'proration');
          }
        }
      }
    }
  }
  // Goodwill credits: part of an invoice handed back to a customer who stays.
  for (const invoice of [...invoices]) {
    const row = invoice.versions[0][1];
    if (row[13] !== 'renewal' || rInvoice() >= 0.004) continue;
    const customer = customers.find((c) => c.id === row[2]) as Customer;
    issue(customer, customer.sub, addDays(String(row[4]), between(rInvoice, 5, 20)), null, null, -round2((Number(row[7]) * between(rInvoice, 30, 100)) / 100), 'refund');
  }

  // ---------------------------------------------------------------------------------------------- what each workspace did

  // One list of rows per day. A day's row is first sent part way through counting for some workspaces, and
  // put right in the next night's file.
  const days = diffDays(start, end) + 1;
  const usageFinal: Value[][][] = Array.from({ length: days }, () => []);
  const usageEarly: Value[][][] = Array.from({ length: days }, () => []);
  const usageFrom = diffDays(start, USAGE_STARTS);
  for (const customer of customers) {
    const sub = customer.sub;
    const random = rng(seed * 7919 + customer.seed);
    const paid = sub.startDay !== undefined;
    // Most trials that never pay never get as far as logging in twice.
    const quiet = !paid && !customer.engaged && random() < 0.75;
    const keen = paid ? 0.5 + random() * 0.48 : customer.engaged ? 0.85 : 0.5;
    const usesSchedules = random() < 0.74;
    const usesParts = random() < 0.47;
    const usesReports = random() < 0.58;
    // Three in ten mobile workspaces lost offline sync with release 4.2 and stayed off the app until it was
    // fixed, some of them for a while after.
    if (customer.usesMobile && random() < 0.3) customer.mobileOutage = addDays(FIX_DAY, random() < 0.45 ? between(random, 0, 3) : between(random, 4, 13));
    if (quiet) continue;
    const from = Math.max(usageFrom, diffDays(start, customer.firstSeen));
    const to = Math.min(days - 1, diffDays(start, customer.lastSeen));
    const trialEnds = addDays(customer.firstSeen, 13);
    for (let d = from; d <= to; d++) {
      const day = addDays(start, d);
      const weekend = weekday(day) >= 5;
      const inTrial = !customer.test && sub.events[0]?.type === 'trial_started' && day <= trialEnds;
      const chance = customer.test ? 0.35 : inTrial ? (customer.engaged ? 0.8 : 0.3) : keen;
      if (random() >= (weekend ? chance * 0.16 : chance)) continue;
      const seats = sub.seats;
      const users = 1 + Math.floor(random() * Math.min(seats, 12) * 0.8);
      const busy = customer.engaged || paid ? 1 : 0.25;
      const created = Math.floor(random() * (2 + users * 1.6) * busy);
      const closed = Math.floor(random() * (2 + users * 1.5) * busy);
      const offApp = customer.mobileOutage !== null && day >= RELEASE_DAY && day < customer.mobileOutage;
      const mobile = customer.usesMobile && !offApp && random() < 0.8 ? 1 + Math.floor(random() * users * 3) : 0;
      const schedules = usesSchedules && random() < 0.55 ? 1 + Math.floor(random() * 5) : 0;
      const parts = usesParts && random() < 0.5 ? 1 + Math.floor(random() * 8) : 0;
      const reports = usesReports && random() < 0.4 ? 1 + Math.floor(random() * 4) : 0;
      usageFinal[d].push([customer.workspace, day, users, created, closed, schedules, mobile, parts, reports]);
      // The first count of the day misses what synced late.
      usageEarly[d].push(random() < 0.06 ? [customer.workspace, day, users, created, Math.floor(closed / 2), schedules, Math.floor(mobile / 2), parts, 0] : usageFinal[d][usageFinal[d].length - 1]);
    }
  }
  const usageFile = (day: string): Value[][] => {
    const d = diffDays(start, day);
    const exported = `${day} 23:50:00`;
    const rows: Value[][] = [];
    for (const back of [2, 1]) if (d - back >= usageFrom) rows.push(...usageFinal[d - back].map((row) => [...row, exported]));
    rows.push(...usageEarly[d].map((row) => [...row, exported]));
    return rows;
  };

  // ---------------------------------------------------------------------------------------------- support tickets

  const rTicket = stream(9);
  const tickets: Ticket[] = [];
  let ticketCount = 20000;
  const lostSync = (c: Customer): boolean => c.mobileOutage !== null;
  for (let m = 0; m <= lastMonth; m++) {
    const first = monthStart(m);
    const last = monthLast(m);
    const planted = size.ticketMonths[monthKey(m)];
    const total = planted?.total ?? Math.round(size.tickets[0] + size.tickets[1] * m);
    const mobile = planted?.mobile ?? Math.round(total * 0.112);
    const around = customers.filter((c) => c.firstSeen <= last && c.lastSeen >= first && (c.sub.startDay !== undefined || c.engaged));
    if (around.length === 0) continue;
    // The other topics keep their usual shares, to the ticket.
    const others: string[] = [];
    let owed = 0;
    for (const topic of TICKET_TOPICS) {
      owed += ((total - mobile) * topic.weight) / 100;
      while (others.length < Math.round(owed)) others.push(topic.name);
    }
    for (let i = 0; i < total; i++) {
      const isMobile = i < mobile;
      const topic = isMobile ? MOBILE_TOPIC : (others[i - mobile] ?? '');
      // During the broken release most sync tickets come from the workspaces that lost it, in the weeks it was broken.
      const broken = isMobile && monthKey(m) === RELEASE_DAY.slice(0, 7);
      const pool = isMobile ? around.filter((c) => c.usesMobile && (!broken || lostSync(c) || rTicket() < 0.2)) : around;
      const customer = weighted(rTicket, pool.length > 0 ? pool : around, (c) => 2 + c.sub.seats);
      let from = customer.firstSeen > first ? customer.firstSeen : first;
      let to = customer.lastSeen < last ? customer.lastSeen : last;
      if (broken && rTicket() < 0.93) {
        from = RELEASE_DAY;
        to = FIX_DAY;
      } else if (isMobile && monthKey(m) === AFTER_FIX && rTicket() < 0.7) {
        to = addDays(first, 8);
      }
      if (from > to) from = to;
      const day = addDays(from, between(rTicket, 0, diffDays(from, to)));
      if (day > end) continue;
      const opened = stamp(rTicket, day);
      const id = String(++ticketCount);
      const company = customer.company;
      const stray = rTicket();
      // Most write from work. A few write from a private address, or from an address nobody has on file.
      const email = stray < 0.015 ? `${person(rTicket)}@${pick(rTicket, SYLLABLES)}${pick(rTicket, SYLLABLES)}-works.example` : company.freeMail || stray < 0.05 ? `${person(rTicket)}@${pick(rTicket, FREE_MAIL)}` : customer.test ? `qa+${between(rTicket, 1, 30)}@${OWN_DOMAIN}` : `${rTicket() < 0.3 ? pick(rTicket, ROLES) : person(rTicket)}@${company.domain}`;
      const workspace = stray < 0.015 || rTicket() < 0.15 ? null : customer.workspace;
      const priority = broken ? pick(rTicket, ['high', 'high', 'urgent', 'normal']) : pick(rTicket, ['low', 'normal', 'normal', 'normal', 'high', 'urgent']);
      const row = (status: string, updatedAt: string): Value[] => [id, email, workspace, topic === '' ? null : topic, priority, opened, status, updatedAt];
      const versions: [string, Value[]][] = [[day, row('open', opened)]];
      const solved = addDays(day, between(rTicket, 0, 6));
      if (solved <= end) versions.push([solved, row('solved', stamp(rTicket, solved))]);
      const closed = addDays(solved, between(rTicket, 5, 9));
      if (closed <= end) versions.push([closed, row('closed', stamp(rTicket, closed))]);
      tickets.push({ versions });
    }
  }

  // ---------------------------------------------------------------------------------------------- CRM rows as exported

  for (const deal of deals) {
    const row = (stage: string, amount: number | null, closeDate: string, modifiedAt: string): Value[] => [
      deal.id, deal.account, deal.type, stage, amount === null ? null : money(amount), deal.source, deal.rep, deal.createdDay, closeDate, modifiedAt,
    ];
    const finish = deal.closeDay ?? addDays(end, between(rCrm, 20, 90));
    const span = Math.max(1, diffDays(deal.createdDay, finish));
    const forecast = addDays(deal.createdDay, between(rCrm, 45, 100));
    // It moves through the stages it reached, evenly spaced, with the forecast close date pushed out as it goes.
    for (let s = 0; s < deal.reached; s++) {
      const day = addDays(deal.createdDay, Math.floor((span * s) / (deal.reached + 1)));
      if (day > end) break;
      const amount = deal.amountLate && s === 0 ? null : deal.amount;
      const guess = addDays(forecast, s * between(rCrm, 0, 15));
      deal.versions.push([day, row(STAGES[s], amount, guess < day ? addDays(day, 14) : guess, stamp(rCrm, day))]);
    }
    if (deal.closeDay !== null && deal.closeDay <= end) {
      deal.versions.push([deal.closeDay, row(deal.outcome === 'won' ? 'Closed won' : 'Closed lost', deal.amount, deal.closeDay, stamp(rCrm, deal.closeDay))]);
    }
  }

  // On 30 October a rep corrects the amount on a deal opened that month, so the CRM always sends a file that day.
  const tidied = deals.find((d) => d.outcome === 'open' && d.amount !== null && d.createdDay >= '2026-10-01' && d.createdDay < AMOUNT_EDIT_DAY && d.versions.length > 0 && d.versions.every(([day]) => day < AMOUNT_EDIT_DAY));
  if (tidied !== undefined && AMOUNT_EDIT_DAY <= end) {
    const edited = [...tidied.versions[tidied.versions.length - 1][1]];
    edited[4] = money((tidied.amount as number) + 1500);
    edited[9] = `${AMOUNT_EDIT_DAY} 11:20:00`;
    tidied.versions.push([AMOUNT_EDIT_DAY, edited]);
  }

  // ---------------------------------------------------------------------------------------------- the price list

  const priceRows: Value[][] = [
    ['starter', 'Starter', 'self-serve', 'month', '19.00', '2024-01-01', null, 1],
    ['starter', 'Starter', 'self-serve', 'year', '204.00', '2024-01-01', null, 1],
    ['crew', 'Crew', 'self-serve', 'month', '39.00', '2024-01-01', '2026-06-30', 2],
    ['crew', 'Crew', 'self-serve', 'month', '49.00', PRICE_RISE, null, 2],
    ['crew', 'Crew', 'self-serve', 'year', '420.00', '2024-01-01', '2026-06-30', 2],
    ['crew', 'Crew', 'self-serve', 'year', '528.00', PRICE_RISE, null, 2],
    ['factory', 'Factory', 'sales-led', 'month', '79.00', '2024-01-01', null, 3],
    ['factory', 'Factory', 'sales-led', 'year', '828.00', '2024-01-01', null, 3],
    ['enterprise', 'Enterprise', 'sales-led', 'month', null, '2024-01-01', null, 4],
    ['enterprise', 'Enterprise', 'sales-led', 'year', null, '2024-01-01', null, 4],
  ];

  // ---------------------------------------------------------------------------------------------- the files

  const eventRow = (e: BillingEvent): Value[] => [
    e.id, e.sub.id, e.sub.customer.id, e.type, e.effective, e.terms.plan, e.terms.interval, e.terms.seats, money(e.terms.unit),
    e.terms.discount > 0 ? e.terms.discount : null, e.terms.discount > 0 ? e.terms.discountEnds : null, e.reason === null || e.reason === '' ? null : e.reason, e.created,
  ];
  const allEvents = subs.flatMap((s) => s.events).filter((e) => dayOf(e.created) <= end).sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1));

  /** The rows a system that sends changed rows would send: for the first export, each row as it stood on the day. */
  const standing = (versioned: { versions: [string, Value[]][] }[], day: string): Value[][] => {
    const out: Value[][] = [];
    for (const item of versioned) {
      let row: Value[] | undefined;
      for (const [when, values] of item.versions) if (when <= day) row = values;
      if (row !== undefined) out.push(row);
    }
    return out;
  };
  const changedOn = (versioned: { versions: [string, Value[]][] }[], day: string): Value[][] => {
    const out: Value[][] = [];
    for (const item of versioned) {
      let row: Value[] | undefined;
      for (const [when, values] of item.versions) if (when === day) row = values;
      if (row !== undefined) out.push(row);
    }
    return out;
  };

  const file = (source: string, table: string, name: string, day: string, columns: string[], rows: Value[][]): LandingFile => ({
    path: `landing/${source}/${table}/${name}.csv`,
    source,
    table,
    day,
    text: toCsv(columns, rows),
  });

  return {
    initial() {
      const name = `history-to-${today}`;
      const usage: Value[][] = [];
      const exported = `${today} 23:50:00`;
      for (let d = usageFrom; d < diffDays(start, today); d++) usage.push(...usageFinal[d].map((row) => [...row, exported]));
      usage.push(...usageEarly[diffDays(start, today)].map((row) => [...row, exported]));
      return [
        file('billing', 'customers', name, today, CUSTOMER_COLUMNS, standing(customers, today)),
        file('billing', 'invoices', name, today, INVOICE_COLUMNS, standing(invoices, today)),
        file('billing', 'subscription_events', name, today, EVENT_COLUMNS, allEvents.filter((e) => dayOf(e.created) <= today).map(eventRow)),
        file('crm', 'accounts', name, today, ACCOUNT_COLUMNS, standing(accounts, today)),
        file('crm', 'opportunities', name, today, OPPORTUNITY_COLUMNS, standing(deals, today)),
        file('finance', 'customer_map', name, today, MAP_COLUMNS, mapAsOf(today)),
        file('finance', 'price_list', name, today, PRICE_COLUMNS, priceRows),
        file('product', 'usage_daily', name, today, USAGE_COLUMNS, usage),
        file('support', 'tickets', name, today, TICKET_COLUMNS, standing(tickets, today)),
      ];
    },

    filesFor(day) {
      if (!(day > today && day <= end)) {
        throw new Error(`There are files for the days after ${today} up to ${end}, and ${JSON.stringify(day)} is not one of them.`);
      }
      // A system that sends changed rows sends nothing on a day when nothing changed. The usage export and
      // the support desk always have something. The two finance tabs come only when somebody edits them.
      const daily: [string, string, string[], Value[][]][] = [
        ['billing', 'customers', CUSTOMER_COLUMNS, changedOn(customers, day)],
        ['billing', 'invoices', INVOICE_COLUMNS, changedOn(invoices, day)],
        ['billing', 'subscription_events', EVENT_COLUMNS, allEvents.filter((e) => dayOf(e.created) === day).map(eventRow)],
        ['crm', 'accounts', ACCOUNT_COLUMNS, changedOn(accounts, day)],
        ['crm', 'opportunities', OPPORTUNITY_COLUMNS, changedOn(deals, day)],
        ['product', 'usage_daily', USAGE_COLUMNS, usageFile(day)],
        ['support', 'tickets', TICKET_COLUMNS, changedOn(tickets, day)],
      ];
      const files: LandingFile[] = daily.filter(([, , , rows]) => rows.length > 0).map(([source, table, columns, rows]) => file(source, table, day, day, columns, rows));
      if (day === MAP_CHANGE_DAY && settled.length > 0) files.push(file('finance', 'customer_map', day, day, MAP_COLUMNS, mapAsOf(day)));
      return files;
    },
  };
};
