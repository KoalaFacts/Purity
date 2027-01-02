export interface Stock {
  id: number;
  symbol: string;
  price: number;
  change: number;
  volume: number;
}

const SYMBOLS = [
  'AAPL',
  'GOOG',
  'MSFT',
  'AMZN',
  'META',
  'TSLA',
  'NVDA',
  'JPM',
  'V',
  'JNJ',
  'WMT',
  'PG',
  'MA',
  'UNH',
  'HD',
  'DIS',
  'BAC',
  'XOM',
  'PFE',
  'KO',
  'PEP',
  'CSCO',
  'INTC',
  'NFLX',
  'CMCSA',
  'ADBE',
  'CRM',
  'ABT',
  'NKE',
  'MRK',
  'T',
  'VZ',
  'CVX',
  'WFC',
  'LLY',
  'TMO',
  'AVGO',
  'COST',
  'DHR',
  'ACN',
  'TXN',
  'MDT',
  'UPS',
  'NEE',
  'HON',
  'PM',
  'QCOM',
  'LOW',
  'UNP',
  'ORCL',
];

// A fresh sequence for each tick keeps queued state updaters pure on replay.
function randomStream(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

export function makeStocks(): Stock[] {
  const random = randomStream(1);
  return SYMBOLS.map((symbol, id) => ({
    id,
    symbol,
    price: 50 + random() * 450,
    change: 0,
    volume: Math.floor(random() * 10_000_000),
  }));
}

export function updateStocks(stocks: Stock[], index: number): Stock[] {
  const random = randomStream(index + 2);
  const next = stocks.slice();
  for (let i = 0; i < 10; i++) {
    const key = Math.floor(random() * next.length);
    const stock = next[key];
    const delta = (random() - 0.5) * 0.06;
    next[key] = {
      ...stock,
      price: Math.max(1, stock.price * (1 + delta)),
      change: delta * 100,
      volume: stock.volume + Math.floor(random() * 1000),
    };
  }
  return next;
}

// Use the local sequence for the next tick even if the framework batches writes.
// Each click publishes exactly total state updates, with no animation-frame work.
export function runUpdates(total: number, publish: (stocks: Stock[]) => void) {
  let stocks = makeStocks();
  for (let index = 0; index < total; index++) {
    stocks = updateStocks(stocks, index);
    publish(stocks);
  }
}
