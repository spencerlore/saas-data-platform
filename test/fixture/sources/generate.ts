// The made-up wholesaler behind the test project's files.
//
// The whole of its history, from the first day of the calendar to the last, is worked out once from the seed.
// initial() and filesFor(day) only cut that history into files, so the same seed always gives the same files
// whatever order they are asked for in.
//
// The mess is planted on purpose, because the loader and the models have to cope with it:
//  - a customer row is sent every time the customer changes, so some customers appear several times;
//  - some customer names arrive with a stray space;
//  - an order line is sometimes sent again a few days later with a different status;
//  - the product list is a whole new file each Monday, and a product's cost changes now and then;
//  - the stock file only lists the products whose level moved that day;
//  - the bank sends nothing at weekends, and not every payment has a memo.
//
// Only plain arithmetic and comparisons are used (no sin, exp or pow), so every machine gets the same history.

import { addDays, diffDays, rng, toCsv, weekday } from '../../../platform/text.ts';
import type { CreateSource, LandingFile, Value } from '../../../platform/types.ts';

const SIZES = {
  small: { customers: 44, joinOneIn: 27, changeOneIn: 14, products: 24, ordersPerDay: 4.85, money: 1 },
  full: { customers: 360, joinOneIn: 3, changeOneIn: 2, products: 96, ordersPerDay: 48.5, money: 10 },
};

const SYLLABLES = ['zu', 'vo', 'ka', 'ri', 'mel', 'tho', 'bri', 'quo', 'nax', 'fen', 'dor', 'yil', 'sha', 'pru', 'gex', 'lom', 'tav', 'ush', 'wem', 'cid'];
const SEGMENTS = ['Retail', 'Trade', 'Online'];
const REGIONS = ['North', 'South', 'East', 'West'];
const TRADING_AS: Record<string, string[]> = {
  Retail: ['Hardware', 'Home Store', 'DIY Centre'],
  Trade: ['Builders', 'Joinery', 'Decorators', 'Electrical Services'],
  Online: ['Direct', 'Online', 'Supplies'],
};
const RANGES: { category: string; items: string[]; cost: [number, number] }[] = [
  { category: 'Fixings', cost: [150, 900], items: ['wood screws 40mm', 'wall plugs', 'coach bolts M8', 'masonry nails', 'washers M6', 'cable clips', 'hex nuts M8', 'panel pins'] },
  { category: 'Hand tools', cost: [600, 4500], items: ['claw hammer', 'tape measure 5m', 'spirit level', 'adjustable spanner', 'wood chisel set', 'hand saw', 'utility knife', 'pliers'] },
  { category: 'Paint', cost: [900, 5200], items: ['white emulsion 5L', 'gloss 1L', 'primer 2.5L', 'masonry paint 5L', 'wood stain 1L', 'undercoat 2.5L', 'floor paint 2.5L', 'varnish 1L'] },
  { category: 'Electrical', cost: [300, 3800], items: ['twin socket', 'light switch', 'junction box', 'LED bulb pack', 'extension lead 5m', 'cable reel 25m', 'fuse pack', 'ceiling rose'] },
];
const WEEKDAY_BUSY = [115, 110, 105, 100, 110, 50, 35];
const MONTH_BUSY = [92, 95, 100, 105, 110, 108, 98, 94, 102, 106, 112, 88];
const ACCOUNTS = { operating: 'Operating', savings: 'Savings', tax: 'Tax reserve' };

interface Customer {
  id: string;
  name: string;
  segment: string;
  region: string;
  signedUp: string;
  email: string | null;
  weight: number;
}

interface Product {
  id: string;
  name: string;
  category: string;
  cost: number;
  price: number;
  onHand: number;
  lot: number;
}

interface Line {
  id: string;
  orderId: string;
  day: string;
  customerId: string;
  productId: string;
  quantity: number;
  price: number;
  status: string;
}

const CUSTOMER_COLUMNS = ['customer_id', 'customer_name', 'segment', 'region', 'signed_up', 'email', 'updated_at'];
const PRODUCT_COLUMNS = ['product_id', 'product_name', 'category', 'unit_cost'];
const ORDER_COLUMNS = ['order_line_id', 'order_id', 'order_date', 'customer_id', 'product_id', 'quantity', 'unit_price', 'status'];
const STOCK_COLUMNS = ['snapshot_date', 'product_id', 'on_hand'];
const BANK_COLUMNS = ['flow_id', 'flow_date', 'account', 'amount', 'memo'];

/** Cents as the text a source system would send: 1234 is "12.34". */
function money(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const whole = Math.floor(Math.abs(cents) / 100);
  return `${sign}${whole}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

export const createSource: CreateSource = ({ seed, scale, info }) => {
  const size = SIZES[scale];
  const { start, today, end } = info.calendar;
  const lastIndex = diffDays(start, end);
  const todayIndex = diffDays(start, today);

  // One stream of random numbers per subject, so changing how one is used leaves the others alone.
  const stream = (n: number): (() => number) => rng(seed * 101 + n);
  const pick = <T>(random: () => number, list: T[]): T => list[Math.floor(random() * list.length)];
  const between = (random: () => number, low: number, high: number): number => low + Math.floor(random() * (high - low + 1));

  // ---------------------------------------------------------------------------------------------- products

  const rProduct = stream(1);
  const products: Product[] = [];
  const productNames = new Set<string>();
  for (let i = 0; i < size.products; i++) {
    const range = RANGES[i % RANGES.length];
    let name = '';
    do {
      const brand = pick(rProduct, SYLLABLES) + pick(rProduct, SYLLABLES);
      name = `${brand[0].toUpperCase()}${brand.slice(1)} ${pick(rProduct, range.items)}`;
    } while (productNames.has(name));
    productNames.add(name);
    const cost = between(rProduct, range.cost[0], range.cost[1]);
    products.push({
      id: `P${pad(i + 1, 3)}`,
      name,
      category: range.category,
      cost,
      price: Math.round((cost * between(rProduct, 135, 190)) / 100),
      onHand: between(rProduct, 200, 600),
      lot: between(rProduct, 250, 500),
    });
  }

  // ---------------------------------------------------------------------------------------------- customers

  const rCustomer = stream(2);
  const customers: Customer[] = [];
  const customerNames = new Set<string>();
  /** Customer rows as sent, by the day they were written. */
  const customerRows = new Map<string, Value[][]>();
  /** Rows written before the calendar starts: accounts that already existed. */
  const openingRows: Value[][] = [];

  const customerRow = (c: Customer, updatedAt: string): Value[] => {
    // About one row in eight arrives with a stray space around the name.
    const untidy = rCustomer() < 0.125;
    const name = untidy ? (rCustomer() < 0.5 ? ` ${c.name}` : `${c.name} `) : c.name;
    return [c.id, name, c.segment, c.region, c.signedUp, c.email, updatedAt];
  };
  const newName = (segment: string): string => {
    for (;;) {
      const word = pick(rCustomer, SYLLABLES) + pick(rCustomer, SYLLABLES) + (rCustomer() < 0.5 ? pick(rCustomer, SYLLABLES) : '');
      const name = `${word[0].toUpperCase()}${word.slice(1)} ${pick(rCustomer, TRADING_AS[segment])}`;
      if (!customerNames.has(name)) {
        customerNames.add(name);
        return name;
      }
    }
  };
  const addCustomer = (signedUp: string): Customer => {
    const segment = pick(rCustomer, SEGMENTS);
    const name = newName(segment);
    const customer: Customer = {
      id: `C${pad(customers.length + 1, 4)}`,
      name,
      segment,
      region: pick(rCustomer, REGIONS),
      signedUp,
      // Addresses use the reserved .example ending. One customer in five has none on file.
      email: rCustomer() < 0.2 ? null : `orders@${name.split(' ')[0].toLowerCase()}.example`,
      weight: between(rCustomer, 1, 5),
    };
    customers.push(customer);
    return customer;
  };
  const changeCustomer = (c: Customer, what: number): void => {
    if (what === 0) c.region = pick(rCustomer, REGIONS.filter((r) => r !== c.region));
    else if (what === 1) c.segment = pick(rCustomer, SEGMENTS.filter((s) => s !== c.segment));
    else if (what === 2) c.name = newName(c.segment);
    else c.email = c.email === null ? `accounts@${c.name.split(' ')[0].toLowerCase()}.example` : null;
  };

  for (let i = 0; i < size.customers; i++) {
    const c = addCustomer(addDays(start, -between(rCustomer, 1, 1095)));
    openingRows.push(customerRow(c, c.signedUp));
  }
  openingRows.sort((a, b) => (String(a[6]) < String(b[6]) ? -1 : String(a[6]) > String(b[6]) ? 1 : 0));

  // One customer is changed on fixed days either side of today, so there is always a customer with several
  // rows in the first export and more to come.
  const plantedChanges = new Map<number, number>([
    [todayIndex - 200, 0],
    [todayIndex - 40, 1],
    [todayIndex + 2, 0],
    [todayIndex + 9, 2],
  ]);
  const PLANTED_CUSTOMER = 2;

  // ---------------------------------------------------------------------------------------------- the days

  const rOrder = stream(3);
  const rResend = stream(4);
  const rCost = stream(5);
  const rBank = stream(6);

  const linesSent = new Map<string, Line[]>();
  const stockRows = new Map<string, Value[][]>();
  const bankRows = new Map<string, Value[][]>();
  /** The product list as it stood at the end of each Monday, and at the end of today. */
  const productLists = new Map<string, Value[][]>();
  const linesByDay: Line[][] = [];
  const resent = new Set<string>();
  // A cost rise is planted three days after today, so the Monday after it carries a changed cost.
  const PLANTED_COST_DAY = todayIndex + 3;
  const PLANTED_COST_PRODUCT = 4;

  let orderNumber = 0;
  let flowNumber = 0;
  let unbanked = 0;
  let goodsBought = 0;
  let savings = 0;
  let opened = false;
  let monthDue = false;
  const flow = (rows: Value[][], day: string, account: string, cents: number, memo: string | null): void => {
    flowNumber += 1;
    rows.push([`BF-${pad(flowNumber, 6)}`, day, account, money(cents), memo]);
  };

  for (let i = 0; i <= lastIndex; i++) {
    const day = addDays(start, i);
    const dayOfWeek = weekday(day);

    // Customers joining and changing.
    const written: Value[][] = [];
    if (rCustomer() * size.joinOneIn < 1) {
      const c = addCustomer(day);
      written.push(customerRow(c, day));
    }
    const planted = plantedChanges.get(i);
    if (planted !== undefined) {
      changeCustomer(customers[PLANTED_CUSTOMER], planted);
      written.push(customerRow(customers[PLANTED_CUSTOMER], day));
    }
    if (rCustomer() * size.changeOneIn < 1) {
      const c = pick(rCustomer, customers);
      if (!written.some((row) => row[0] === c.id)) {
        changeCustomer(c, between(rCustomer, 0, 3));
        written.push(customerRow(c, day));
      }
    }
    if (written.length > 0) customerRows.set(day, written);

    // The bank works on weekdays. Money from orders is banked the next working day, suppliers are paid on
    // Fridays, and the month's fixed payments go out on its first working day.
    if (day.endsWith('-01') && i > 0) monthDue = true;
    const flows: Value[][] = [];
    if (dayOfWeek < 5) {
      if (!opened) {
        flow(flows, day, ACCOUNTS.operating, -15000000 * size.money, 'Opening stock purchase');
        opened = true;
      }
      if (unbanked > 0) {
        flow(flows, day, ACCOUNTS.operating, unbanked, rBank() < 0.2 ? null : 'Card and invoice receipts');
        unbanked = 0;
      }
      if (dayOfWeek === 4 && goodsBought > 0) {
        flow(flows, day, ACCOUNTS.operating, -goodsBought, 'Supplier payment run');
        goodsBought = 0;
      }
      if (monthDue) {
        monthDue = false;
        flow(flows, day, ACCOUNTS.operating, -420000 * size.money, 'Rent');
        flow(flows, day, ACCOUNTS.operating, -850000 * size.money, 'Payroll');
        flow(flows, day, ACCOUNTS.operating, -300000 * size.money, 'Transfer to tax reserve');
        flow(flows, day, ACCOUNTS.tax, 300000 * size.money, 'Transfer from operating');
        flow(flows, day, ACCOUNTS.operating, -200000 * size.money, 'Transfer to savings');
        flow(flows, day, ACCOUNTS.savings, 200000 * size.money, 'Transfer from operating');
        savings += 200000 * size.money;
        const interest = Math.round((savings * 3) / 1000);
        savings += interest;
        flow(flows, day, ACCOUNTS.savings, interest, null);
      }
    }
    if (flows.length > 0) bankRows.set(day, flows);

    // Orders. Busier on weekdays, busier in some months, and growing over the history.
    const busy = (size.ordersPerDay * WEEKDAY_BUSY[dayOfWeek] * MONTH_BUSY[Number(day.slice(5, 7)) - 1] * (100 + Math.floor((45 * i) / todayIndex))) / 1000000;
    const chances = Math.max(16, Math.ceil(busy * 2));
    let orders = 0;
    for (let n = 0; n < chances; n++) if (rOrder() * chances < busy) orders += 1;

    const sold = new Map<number, number>();
    const lines: Line[] = [];
    const totalWeight = customers.reduce((sum, c) => sum + c.weight, 0);
    for (let n = 0; n < orders; n++) {
      let at = rOrder() * totalWeight;
      const customer = customers.find((c) => (at -= c.weight) < 0) ?? customers[customers.length - 1];
      orderNumber += 1;
      const orderId = `SO-${pad(orderNumber, 6)}`;
      const chosen = new Set<number>();
      const lineCount = between(rOrder, 1, 4);
      while (chosen.size < lineCount) chosen.add(Math.floor(rOrder() * products.length));
      let lineNumber = 0;
      for (const p of chosen) {
        lineNumber += 1;
        const product = products[p];
        const quantity = 1 + Math.floor(rOrder() * rOrder() * 24);
        // Trade customers get eight percent off.
        const price = customer.segment === 'Trade' ? Math.round((product.price * 92) / 100) : product.price;
        const roll = rOrder();
        const status = roll < 0.06 ? 'returned' : roll < 0.14 ? 'placed' : 'shipped';
        lines.push({ id: `${orderId}-${lineNumber}`, orderId, day, customerId: customer.id, productId: product.id, quantity, price, status });
        sold.set(p, (sold.get(p) ?? 0) + quantity);
        if (status !== 'returned') unbanked += quantity * price;
        goodsBought += quantity * product.cost;
      }
    }
    linesByDay.push(lines);

    // Now and then a line from the last few days is sent again, with a different status. One is always
    // sent again the day after today.
    const sent = [...lines];
    const wanted = i === todayIndex + 1 || rResend() < (i > todayIndex ? 0.2 : 0.05);
    if (wanted) {
      const earlier = [1, 2, 3, 4, 5, 6].flatMap((back) => (i - back >= 0 ? linesByDay[i - back] : [])).filter((line) => !resent.has(line.id));
      if (earlier.length > 0) {
        const again = pick(rResend, earlier);
        resent.add(again.id);
        sent.push({ ...again, status: again.status === 'shipped' ? 'returned' : 'shipped' });
      }
    }
    if (sent.length > 0) linesSent.set(day, sent);

    // Stock: take off what was sold, restock a product that runs low, and report the levels that moved.
    // The first count covers every product.
    const counted: Value[][] = [];
    products.forEach((product, p) => {
      const out = sold.get(p) ?? 0;
      if (out === 0 && i > 0) return;
      product.onHand -= out;
      while (product.onHand < 80) product.onHand += product.lot;
      counted.push([day, product.id, product.onHand]);
    });
    if (counted.length > 0) stockRows.set(day, counted);

    // Costs creep up: every so often one product costs a few percent more.
    if (i === PLANTED_COST_DAY) {
      products[PLANTED_COST_PRODUCT].cost = Math.round((products[PLANTED_COST_PRODUCT].cost * 110) / 100);
    } else if (rCost() * 45 < 1) {
      const product = pick(rCost, products);
      product.cost = Math.round((product.cost * between(rCost, 103, 112)) / 100);
    }
    if (dayOfWeek === 0 || i === todayIndex) {
      productLists.set(day, products.map((p) => [p.id, p.name, p.category, money(p.cost)]));
    }
  }

  // ---------------------------------------------------------------------------------------------- the files

  const lineRow = (line: Line): Value[] => [line.id, line.orderId, line.day, line.customerId, line.productId, line.quantity, money(line.price), line.status];
  const file = (source: string, table: string, name: string, day: string, columns: string[], rows: Value[][]): LandingFile => ({
    path: `landing/${source}/${table}/${name}.csv`,
    source,
    table,
    day,
    text: toCsv(columns, rows),
  });
  /** Everything a per-day map holds from the first day up to and including today, in day order. */
  const upToToday = <T>(byDay: Map<string, T[]>): T[] => {
    const out: T[] = [];
    for (let i = 0; i <= todayIndex; i++) out.push(...(byDay.get(addDays(start, i)) ?? []));
    return out;
  };

  return {
    initial() {
      const name = `history-to-${today}`;
      return [
        file('bank', 'flows', name, today, BANK_COLUMNS, upToToday(bankRows)),
        file('shop', 'customers', name, today, CUSTOMER_COLUMNS, [...openingRows, ...upToToday(customerRows)]),
        file('shop', 'orders', name, today, ORDER_COLUMNS, upToToday(linesSent).map(lineRow)),
        file('shop', 'products', name, today, PRODUCT_COLUMNS, productLists.get(today) ?? []),
        file('stock', 'levels', name, today, STOCK_COLUMNS, upToToday(stockRows)),
      ];
    },

    filesFor(day) {
      if (!(day > today && day <= end)) {
        throw new Error(`There are files for the days after ${today} up to ${end}, and ${JSON.stringify(day)} is not one of them.`);
      }
      const files: LandingFile[] = [];
      const bank = bankRows.get(day);
      if (bank !== undefined) files.push(file('bank', 'flows', day, day, BANK_COLUMNS, bank));
      const changed = customerRows.get(day);
      if (changed !== undefined) files.push(file('shop', 'customers', day, day, CUSTOMER_COLUMNS, changed));
      const sent = linesSent.get(day);
      if (sent !== undefined) files.push(file('shop', 'orders', day, day, ORDER_COLUMNS, sent.map(lineRow)));
      const list = productLists.get(day);
      if (list !== undefined && weekday(day) === 0) files.push(file('shop', 'products', day, day, PRODUCT_COLUMNS, list));
      const counted = stockRows.get(day);
      if (counted !== undefined) files.push(file('stock', 'levels', day, day, STOCK_COLUMNS, counted));
      return files;
    },
  };
};
