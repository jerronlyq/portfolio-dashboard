// Default Mock Data
const DEFAULT_CSV_DATA = `Ticker,Category,Total Cost Price,Shares,Currency
AAPL,Tech,15000.00,100,USD
MSFT,Tech,14000.00,50,USD
VOO,ETF,76000.00,200,USD
TSLA,Auto,6000.00,30,USD
NVDA,Tech,16000.00,40,USD`;

const DEFAULT_REALIZED_DATA = `Ticker,Category,Total Buy Cost,Total shares,Total Sell Price,Commission fees,Currency
NFLX,Tech,1500.00,10,2500.00,5.00,USD
GOOGL,Tech,3000.00,25,3100.00,0,USD
DBS,Bank,5000.00,100,6000.00,10.00,SGD`;

// Per-ticker line colours — shared between chips and chart datasets
const CHART_COLORS = ['#12315F', '#2F80C0', '#0F7B45', '#B7791F', '#7C3AED', '#C0262D', '#0E7490', '#6B7280'];

// Classic Statement chart theme (light surfaces) — keep in sync with styles.css tokens.
const CHART_BRAND      = '#12315F';
const CHART_BRAND_MID  = '#4F86C6';
const CHART_BRAND_SOFT = '#A9C6E8';
const CHART_TICK       = '#5B6577';
const CHART_GRID       = '#E8ECF1';
const CHART_POS        = '#0F7B45';
const CHART_NEG        = '#C0262D';

// Fixed tab names within the single Google Sheet — must match the
// ACTIVE_SHEET / REALIZED_SHEET / SNAPSHOT_SHEET constants in
// google-apps-script-write-handler.gs exactly.
const SHEET_ACTIVE_TAB       = 'Active Holdings';
const SHEET_REALIZED_TAB     = 'Realized History';
const SHEET_SNAPSHOT_TAB     = 'Snapshots';
const SHEET_TRANSACTIONS_TAB = 'Transactions';

let allocationChartInstance   = null;
let holdingsHeatmapInstance   = null;
let divergingChartInstance    = null;
let historyChartInstance      = null;
let monthlyChartInstance      = null;
let txnMonthlyChartInstance   = null;
let epsChartInstance          = null;

// ── Global State ──────────────────────────────────────────────────────────────
let activeCurrency        = 'USD';
let currentSgdRate        = 1.35;
let currentTab            = 'active';
let currentSort           = { column: null, direction: 'asc', table: null };
let globalActiveData      = [];
let globalRealizedData    = [];
let globalTransactionLog  = [];
let globalSnapshotData    = null;   // { dates[], tickers[], series{} }
let lastPriceUpdate       = null;
let activeHistoryRange    = 'All';
let selectedHistoryTickers = new Set();
let selectedRealizedYear  = 'All';
let selectedTxnYear       = 'All';
let txnChartView          = 'monthly'; // 'monthly' | 'yearly'
let positionsGroupBy      = (() => { try { return localStorage.getItem('positions_group_by') || 'category'; } catch (e) { return 'category'; } })();
// Month pickers on Activity and Realized P&L: 'All' or a 'YYYY-MM' key,
// defaulting to the current month. They filter each page's summary figures
// and table; the trend charts keep their own year filters.
let selectedTxnMonth      = currentMonthKey();
let selectedRealizedMonth = currentMonthKey();

// Pagination: page 1 is always index 0 of the already-sorted/filtered array.
// A distinct page counter per table since each paginates independently.
const PAGE_SIZE = 20;
let activePage       = 1;
let realizedPage     = 1;
let transactionsPage = 1;

// Insights tab: session-only cache (no localStorage) keyed by normalized
// ticker, so revisiting a ticker or switching tabs costs zero extra API
// calls until the user explicitly hits Refresh.
let insightsCache = { news: {}, recommendation: {}, earnings: {} };
let selectedInsightsTicker = null; // null = "All My Holdings"
const NEWS_LOOKBACK_DAYS = 30;
const TOP_STORIES_LIMIT  = 5;

// Finnhub aggregates from a very wide range of publishers (confirmed:
// everything from Reuters down to small regional outlets) with no
// importance/relevance score of its own — this curated list of recognized
// major financial/business outlets is the "source reputation" heuristic
// used to surface a Top Stories section. Matched as a case-insensitive
// substring against the article's `source` field.
const MAJOR_NEWS_SOURCES = [
  'reuters', 'bloomberg', 'cnbc', 'wall street journal', 'wsj', 'marketwatch',
  'associated press', 'yahoo finance', 'financial times', "barron's", 'barrons',
  'forbes', 'business insider', 'motley fool', "investor's business daily",
  'zacks', 'benzinga', 'seeking alpha', 'new york times', 'axios',
  'fox business', 'npr', 'the economist',
];
const isMajorSource = (source) => {
  const s = String(source || '').toLowerCase();
  return MAJOR_NEWS_SOURCES.some(name => s.includes(name));
};

const MONTH_LABELS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

// A function declaration (hoisted) because the month-picker state above is
// initialised from it before this line runs.
function currentMonthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// ── Module-Level Utilities ────────────────────────────────────────────────────

const parseNum = (val) => parseFloat(String(val).replace(/[^0-9.-]+/g, '')) || 0;

// Unlike CSV/user-entered fields elsewhere in this file, Finnhub news
// headlines/sources/URLs are third-party external content interpolated
// into innerHTML — escape before rendering to avoid an XSS vector.
const escapeHtml = (str) => String(str || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const findValue = (row, keys) => {
  const match = Object.keys(row).find(k =>
    keys.some(key => k.toLowerCase().includes(key.toLowerCase()))
  );
  return match ? row[match] : '';
};

const nameOf = (ticker) => TICKER_NAME_MAP[ticker] || ticker;

// Accepts either a bare Spreadsheet ID or a full Sheets URL and returns just
// the ID, so users can paste whichever they have on hand.
const extractSheetId = (input) => {
  const trimmed = String(input || '').trim();
  const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : trimmed;
};

// Google's gviz endpoint takes a sheet NAME (not a gid), so all three tabs'
// CSV URLs can be derived from one Spreadsheet ID + the fixed tab names
// above — no per-tab "Publish to web" step needed, just Sheet-level "Anyone
// with the link can view" sharing.
const buildSheetCsvUrl = (sheetId, tabName) =>
  `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tabName)}`;

// Default sort for the Realized History table: newest transaction first.
// Applied wherever globalRealizedData is (re)populated — a manual column
// header click (see the sort listener further down) overrides this until
// the next reload/optimistic update re-establishes it.
const sortRealizedByDateDesc = (arr) =>
  arr.sort((a, b) => (new Date(b.date).getTime() || 0) - (new Date(a.date).getTime() || 0));

const toDisplayCurrency = (v) => activeCurrency === 'SGD' ? v * currentSgdRate : v;

// Auto-appends .SI for SGD-denominated tickers missing an exchange qualifier
const normalizeTicker = (raw, currency = 'USD') => {
  let t = String(raw).trim().toUpperCase();
  if (t === 'BTCUSD') return 'BTC-USD';
  if (t === 'ETHUSD') return 'ETH-USD';
  if (t === 'SOLUSD') return 'SOL-USD';
  if (currency === 'SGD' && !t.includes('.')) return t + '.SI';
  return t;
};

const FINNHUB_CRYPTO_MAP = {
  'BTC-USD': 'BINANCE:BTCUSDT',
  'ETH-USD': 'BINANCE:ETHUSDT',
  'SOL-USD': 'BINANCE:SOLUSDT',
};
const toFinnhubSymbol = (ticker) => FINNHUB_CRYPTO_MAP[ticker] || ticker;

// Exchange suffixes Finnhub's free tier doesn't cover (confirmed against
// their pricing page: "International Market Data" is paid-only) — must
// match NON_US_SUFFIXES in backend/google-apps-script-write-handler.gs.
// These are excluded from the Finnhub batch below (they'd just fail) and
// instead come from the "Live Price" column the Apps Script backend keeps
// fresh via Yahoo. NOT "any ticker with a dot": BRK.B is a normal US
// ticker that happens to contain one and must stay on the Finnhub path.
const NON_US_SUFFIXES = ['.SI', '.L', '.DE', '.PA', '.AS', '.SW', '.HK', '.TO'];
const hasNonUsSuffix = (ticker) => NON_US_SUFFIXES.some(sfx => ticker.endsWith(sfx));

const SOURCE_COLORS = {
  'Finnhub': 'var(--accent-orange)',
  'Yahoo':   'var(--accent-cyan)',
};

const formatCurrency = (value) => {
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency: activeCurrency === 'SGD' ? 'SGD' : 'USD',
    minimumFractionDigits: 2, maximumFractionDigits: 2
  }).format(toDisplayCurrency(value));
};

// Compact axis-label formatter: $182k, $1.2M, etc.
// One decimal where needed so $3.5k and $4k ticks don't both read "$4k";
// negatives get a leading minus instead of falling through to "$-1234".
const formatAxisValue = (val) => {
  const converted = toDisplayCurrency(val);
  const symbol    = activeCurrency === 'SGD' ? 'S$' : '$';
  const sign      = converted < 0 ? '−' : '';
  const abs       = Math.abs(converted);
  const trim      = (n) => String(Number(n.toFixed(1)));
  if (abs >= 1_000_000) return `${sign}${symbol}${trim(abs / 1_000_000)}M`;
  if (abs >= 1_000)     return `${sign}${symbol}${trim(abs / 1_000)}k`;
  return `${sign}${symbol}${abs.toFixed(0)}`;
};

function updateLastRefreshed() {
  lastPriceUpdate = new Date();
  const el = document.getElementById('last-updated');
  if (el) el.textContent = `Updated: ${lastPriceUpdate.toLocaleTimeString()}`;
}

// ── Source Status Pills ───────────────────────────────────────────────────────

function updateSourcePills() {
  [
    { id: 'pill-sheet',       key: 'saved_sheet_id',       cls: 'pill-cyan'   },
    { id: 'pill-finnhub',     key: 'finnhub_api_key',      cls: 'pill-orange' },
  ].forEach(({ id, key, cls }) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = `source-pill ${localStorage.getItem(key) ? cls : ''}`;
  });

  const writePill = document.getElementById('pill-write');
  if (writePill) {
    const configured = localStorage.getItem('saved_write_url') && localStorage.getItem('write_token');
    writePill.className = `source-pill ${configured ? 'pill-pink' : ''}`;
  }
}

// ── Exchange Rate ─────────────────────────────────────────────────────────────

async function fetchExchangeRate() {
  try {
    const response = await fetch('https://open.er-api.com/v6/latest/USD');
    const data = await response.json();
    if (data?.rates?.SGD) {
      currentSgdRate = data.rates.SGD;
      const display = document.getElementById('exchange-rate-display');
      if (display) display.textContent = `1 USD = ${currentSgdRate.toFixed(4)} SGD`;
    }
  } catch (e) {
    console.error('Failed to fetch live exchange rate; using 1.35 fallback.', e);
  }
}


// ── Offline Ticker Name Dictionary ───────────────────────────────────────────

const TICKER_NAME_MAP = {
  'AAPL': 'Apple Inc.', 'MSFT': 'Microsoft Corp.', 'NVDA': 'NVIDIA Corp.', 'AMZN': 'Amazon.com Inc.',
  'GOOGL': 'Alphabet Inc. (Class A)', 'GOOG': 'Alphabet Inc. (Class C)', 'META': 'Meta Platforms Inc.',
  'BRK.B': 'Berkshire Hathaway', 'TSLA': 'Tesla Inc.', 'UNH': 'UnitedHealth Group',
  'JNJ': 'Johnson & Johnson', 'XOM': 'Exxon Mobil Corp.', 'JPM': 'JPMorgan Chase & Co.',
  'V': 'Visa Inc.', 'PG': 'Procter & Gamble Co.', 'HD': 'The Home Depot Inc.',
  'CVX': 'Chevron Corp.', 'MA': 'Mastercard Inc.', 'ABBV': 'AbbVie Inc.',
  'LLY': 'Eli Lilly and Co.', 'MRK': 'Merck & Co.', 'PEP': 'PepsiCo Inc.',
  'KO': 'The Coca-Cola Co.', 'AVGO': 'Broadcom Inc.', 'PFE': 'Pfizer Inc.',
  'TMO': 'Thermo Fisher Scientific', 'COST': 'Costco Wholesale Corp.', 'CSCO': 'Cisco Systems Inc.',
  'MCD': "McDonald's Corp.", 'CRM': 'Salesforce Inc.', 'DHR': 'Danaher Corp.',
  'BAC': 'Bank of America Corp.', 'ABT': 'Abbott Laboratories', 'ACN': 'Accenture plc',
  'LIN': 'Linde plc', 'ORCL': 'Oracle Corp.', 'ADBE': 'Adobe Inc.',
  'NFLX': 'Netflix Inc.', 'DIS': 'The Walt Disney Co.', 'INTC': 'Intel Corp.',
  'AMD': 'Advanced Micro Devices', 'CMCSA': 'Comcast Corp.', 'TXN': 'Texas Instruments Inc.',
  'VZ': 'Verizon Communications Inc.', 'NKE': 'NIKE Inc.', 'WMT': 'Walmart Inc.',
  'QCOM': 'QUALCOMM Inc.', 'T': 'AT&T Inc.', 'BA': 'The Boeing Co.', 'IBM': 'International Business Machines',
  'NOW': 'ServiceNow Inc.', 'UBER': 'Uber Technologies', 'SQ': 'Block Inc.',
  'PLTR': 'Palantir Technologies', 'SNOW': 'Snowflake Inc.', 'SHOP': 'Shopify Inc.',
  'VOO': 'Vanguard S&P 500 ETF', 'SPY': 'SPDR S&P 500 ETF', 'QQQ': 'Invesco QQQ Trust',
  'IVV': 'iShares Core S&P 500 ETF', 'VTI': 'Vanguard Total Stock Market ETF',
  'ARKK': 'ARK Innovation ETF', 'SCHD': 'Schwab US Dividend Equity ETF',
  'DBS': 'DBS Group Holdings Ltd', 'D05.SI': 'DBS Group Holdings Ltd',
  'OCBC': 'OCBC Bank', 'O39.SI': 'OCBC Bank',
  'UOB': 'United Overseas Bank (UOB)', 'U11.SI': 'United Overseas Bank (UOB)',
  'Z74.SI': 'Singtel', 'C38U.SI': 'CapitaLand Integrated Commercial Trust', 'C6L.SI': 'Singapore Airlines',
  'BTC-USD': 'Bitcoin', 'ETH-USD': 'Ethereum', 'SOL-USD': 'Solana'
};

// ── Live Price Fetching ───────────────────────────────────────────────────────

async function fetchLivePrices(tickers) {
  const dictionary = {};
  if (!tickers || tickers.length === 0) return dictionary;

  const cleanTickers = [...new Set(
    tickers
      .map(t => normalizeTicker(t))
      .filter(t => t && t !== 'UNKNOWN' && !t.includes('LOADING'))
  )];
  if (cleanTickers.length === 0) return dictionary;

  const finnhubKey = localStorage.getItem('finnhub_api_key') || '';

  // ── 1. Finnhub — US stocks, ETFs, crypto (direct CORS, no proxy) ─────────
  if (finnhubKey) {
    const finnhubTickers = cleanTickers.filter(t => !hasNonUsSuffix(t));
    await Promise.all(finnhubTickers.map(async (ticker) => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(
          `https://finnhub.io/api/v1/quote?symbol=${toFinnhubSymbol(ticker)}&token=${finnhubKey}`,
          { signal: controller.signal }
        );
        clearTimeout(timer);
        if (res.ok) {
          const data = await res.json();
          if (data.c > 0) {
            dictionary[ticker] = { price: data.c, changePct: data.dp, name: nameOf(ticker), source: 'Finnhub' };
            console.log(`[Finnhub] ${ticker}: ${data.c} (${data.dp}%)`);
          }
        }
      } catch (e) {
        console.warn(`[Finnhub] failed for ${ticker}:`, e);
      }
    }));
  }

  // ── 2. Non-US tickers (SGX, LSE, Xetra, ...) — NOT fetched here ─────────
  // Yahoo's API has no CORS headers and the public CORS proxies this used
  // to relay through are dead. These prices come from a "Live Price"
  // column that the Apps Script backend (refreshLivePrices) keeps fresh on
  // the sheet; processData() reads that column when no live quote is found
  // for a ticker. Nothing to do here.

  // ── 4. Apply static names ─────────────────────────────────────────────────
  cleanTickers.forEach(ticker => {
    const staticName = TICKER_NAME_MAP[ticker];
    if (staticName) {
      if (dictionary[ticker]) dictionary[ticker].name = staticName;
      else dictionary[ticker] = { price: 0, name: staticName };
    }
  });

  console.log('[fetchLivePrices] result:', dictionary);
  return dictionary;
}

// ── Refresh Active Prices In-Place ───────────────────────────────────────────

async function refreshPrices() {
  if (globalActiveData.length === 0) return;
  const loader = document.getElementById('loading');
  if (loader) {
    loader.querySelector('p').textContent = 'Refreshing live prices...';
    loader.classList.remove('hidden');
  }

  const tickers = globalActiveData.map(item => normalizeTicker(item.ticker, item.originalBase));
  const prices  = await fetchLivePrices(tickers);

  globalActiveData = globalActiveData.map(item => {
    const cleanTicker = normalizeTicker(item.ticker, item.originalBase);
    const dictData    = prices[cleanTicker];
    if (!dictData?.price) return item;

    let mktPrice = dictData.price;
    if (item.originalBase === 'SGD' && currentSgdRate > 0) mktPrice /= currentSgdRate;

    const totalCostVal = item.costPrice * item.shares;
    const totalMktVal  = item.shares * mktPrice;
    const profit       = totalMktVal - totalCostVal;
    const profitPct    = totalCostVal > 0 ? (profit / totalCostVal) * 100 : 0;

    return { ...item, mktPrice, totalMktVal, profit, profitPct, dayChangePct: dictData.changePct, source: dictData.source };
  });

  updateLastRefreshed();
  if (loader) loader.classList.add('hidden');
  if (currentTab === 'active') renderDashboard();
}

// ── Insights: Finnhub News / Recommendations / Earnings ─────────────────────
//
// Unlike fetchLivePrices() (which falls back to the sheet's "Live Price"
// column for non-US tickers, via the Apps Script backend), these three
// endpoints are Finnhub-only with no fallback source, and Finnhub's free
// tier is US-coverage — non-US tickers will just come back empty, which
// the render functions already treat as a normal empty state rather than
// an error.

async function fetchTickerNews(ticker, { force = false } = {}) {
  if (!force && insightsCache.news[ticker]) return insightsCache.news[ticker];

  const finnhubKey = localStorage.getItem('finnhub_api_key') || '';
  if (!finnhubKey) return [];

  const to   = new Date();
  const from = new Date(to.getTime() - NEWS_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const fmt  = (d) => d.toISOString().split('T')[0];

  let result = [];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(
      `https://finnhub.io/api/v1/company-news?symbol=${toFinnhubSymbol(ticker)}&from=${fmt(from)}&to=${fmt(to)}&token=${finnhubKey}`,
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) result = data;
    }
  } catch (e) {
    console.warn(`[Finnhub news] failed for ${ticker}:`, e);
  }

  insightsCache.news[ticker] = result;
  return result;
}

async function fetchAllHoldingsNews({ force = false } = {}) {
  const tickers = [...new Set(globalActiveData.map(item => normalizeTicker(item.ticker, item.originalBase)))];
  const lists = await Promise.all(tickers.map(t => fetchTickerNews(t, { force })));

  const merged = [];
  tickers.forEach((ticker, i) => {
    lists[i].forEach(item => merged.push({ ...item, _ticker: ticker }));
  });
  merged.sort((a, b) => b.datetime - a.datetime);
  return merged;
}

async function fetchTickerRecommendation(ticker, { force = false } = {}) {
  if (!force && insightsCache.recommendation[ticker] !== undefined) return insightsCache.recommendation[ticker];

  const finnhubKey = localStorage.getItem('finnhub_api_key') || '';
  if (!finnhubKey) return null;

  let result = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(
      `https://finnhub.io/api/v1/stock/recommendation?symbol=${toFinnhubSymbol(ticker)}&token=${finnhubKey}`,
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) result = data[0];
    }
  } catch (e) {
    console.warn(`[Finnhub recommendation] failed for ${ticker}:`, e);
  }

  insightsCache.recommendation[ticker] = result;
  return result;
}

async function fetchTickerEarnings(ticker, { force = false } = {}) {
  if (!force && insightsCache.earnings[ticker]) return insightsCache.earnings[ticker];

  const finnhubKey = localStorage.getItem('finnhub_api_key') || '';
  if (!finnhubKey) return [];

  let result = [];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(
      `https://finnhub.io/api/v1/stock/earnings?symbol=${toFinnhubSymbol(ticker)}&token=${finnhubKey}`,
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      // Finnhub returns most-recent-quarter first; reverse to chronological
      // order so it can be handed straight to Chart.js as left-to-right labels.
      if (Array.isArray(data)) result = [...data].reverse();
    }
  } catch (e) {
    console.warn(`[Finnhub earnings] failed for ${ticker}:`, e);
  }

  insightsCache.earnings[ticker] = result;
  return result;
}

// Single entry point for tab-open / ticker-change / Refresh-click. News for
// all held tickers is always (re)loaded; recommendation + earnings are only
// fetched for selectedInsightsTicker if one is actually selected, keeping
// call volume to ~1/ticker for news plus 2 extra calls only when a specific
// ticker is inspected.
async function loadInsightsData({ force = false } = {}) {
  if (!localStorage.getItem('finnhub_api_key')) return;

  await fetchAllHoldingsNews({ force });

  if (selectedInsightsTicker) {
    await Promise.all([
      fetchTickerRecommendation(selectedInsightsTicker, { force }),
      fetchTickerEarnings(selectedInsightsTicker, { force }),
    ]);
  }
}

// ── Application Init ──────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  await fetchExchangeRate();
  try { if (typeof feather !== 'undefined') feather.replace(); } catch (e) {}
  if (typeof Chart !== 'undefined') {
    Chart.defaults.color = CHART_TICK;
    Chart.defaults.font.family = "'Inter', sans-serif";
  }

  // ── Settings drawer (data sources) ────────────────────────────────────────

  const sourcesBody     = document.getElementById('sources-body');
  const sourcesBackdrop = document.getElementById('sources-backdrop');

  const setSourcesOpen = (open) => {
    sourcesBody.classList.toggle('open', open);
    sourcesBody.setAttribute('aria-hidden', String(!open));
    sourcesBackdrop?.classList.toggle('hidden', !open);
    if (open) document.getElementById('sheet-id')?.focus();
  };

  document.getElementById('sources-toggle')?.addEventListener('click', () => {
    setSourcesOpen(!sourcesBody.classList.contains('open'));
  });
  document.getElementById('sources-manage')?.addEventListener('click', () => setSourcesOpen(true));
  document.getElementById('sources-close')?.addEventListener('click', () => setSourcesOpen(false));
  sourcesBackdrop?.addEventListener('click', () => setSourcesOpen(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sourcesBody.classList.contains('open')) setSourcesOpen(false);
  });

  // First visit (nothing connected yet): open the drawer so setup is obvious.
  if (!localStorage.getItem('saved_sheet_id')) setSourcesOpen(true);

  updateSourcePills();

  // ── Currency toggle (USD / SGD segmented control) ─────────────────────────

  const setCurrency = (ccy) => {
    activeCurrency = ccy;
    ['USD', 'SGD'].forEach(c => {
      const btn = document.getElementById(`ccy-${c.toLowerCase()}`);
      if (!btn) return;
      btn.classList.toggle('active', c === ccy);
      btn.setAttribute('aria-pressed', String(c === ccy));
    });
    renderDashboard();
  };
  document.getElementById('ccy-usd')?.addEventListener('click', () => setCurrency('USD'));
  document.getElementById('ccy-sgd')?.addEventListener('click', () => setCurrency('SGD'));

  // ── Positions "Group by" ──────────────────────────────────────────────────

  const groupBySelect = document.getElementById('group-by');
  if (groupBySelect) {
    groupBySelect.value = positionsGroupBy;
    groupBySelect.addEventListener('change', () => {
      positionsGroupBy = groupBySelect.value;
      try { localStorage.setItem('positions_group_by', positionsGroupBy); } catch (e) {}
      activePage = 1;
      if (currentTab === 'active') renderDashboard();
    });
  }

  // ── Tab switching ─────────────────────────────────────────────────────────

  function activateTab(tabId) {
    ['tab-active', 'tab-realized', 'tab-history', 'tab-insights', 'tab-transactions'].forEach(id => {
      document.getElementById(id).classList.remove('active');
    });
    document.getElementById(tabId).classList.add('active');

    document.getElementById('portfolio-content').classList.toggle('hidden', tabId !== 'tab-active' && tabId !== 'tab-realized');
    document.getElementById('history-content').classList.toggle('hidden', tabId !== 'tab-history');
    document.getElementById('insights-content').classList.toggle('hidden', tabId !== 'tab-insights');
    document.getElementById('transactions-content').classList.toggle('hidden', tabId !== 'tab-transactions');
  }

  document.getElementById('tab-active').addEventListener('click', () => {
    currentTab = 'active';
    activateTab('tab-active');
    renderDashboard();
  });

  document.getElementById('tab-realized').addEventListener('click', () => {
    currentTab = 'realized';
    activateTab('tab-realized');
    renderDashboard();
  });

  document.getElementById('tab-history').addEventListener('click', () => {
    currentTab = 'history';
    activateTab('tab-history');
    renderHistoryTab();
  });

  document.getElementById('tab-insights').addEventListener('click', () => {
    currentTab = 'insights';
    activateTab('tab-insights');
    renderInsightsTab();
  });

  document.getElementById('tab-transactions').addEventListener('click', () => {
    currentTab = 'transactions';
    activateTab('tab-transactions');
    renderTransactionsTab();
  });

  // ── Sheet sync (single Sheet ID drives all four tabs) ─────────────────────

  document.getElementById('save-sheet-btn').addEventListener('click', () => {
    const raw = document.getElementById('sheet-id').value.trim();
    if (!raw) { alert("Please paste your Google Sheet link or ID."); return; }

    const sheetId = extractSheetId(raw);
    localStorage.setItem('saved_sheet_id', sheetId);
    updateSourcePills();
    fetchRemoteCSV(buildSheetCsvUrl(sheetId, SHEET_ACTIVE_TAB),       'active');
    fetchRemoteCSV(buildSheetCsvUrl(sheetId, SHEET_REALIZED_TAB),     'realized');
    fetchRemoteCSV(buildSheetCsvUrl(sheetId, SHEET_SNAPSHOT_TAB),     'snapshot');
    fetchRemoteCSV(buildSheetCsvUrl(sheetId, SHEET_TRANSACTIONS_TAB), 'transactions');
  });

  // ── Offline file upload ───────────────────────────────────────────────────

  document.getElementById('csv-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    Papa.parse(file, {
      header: true, skipEmptyLines: true,
      complete: (results) => processData(results.data, currentTab),
      error: (err) => alert('Error parsing file.\n' + err.message)
    });
    e.target.value = '';
  });

  // ── Finnhub API key ───────────────────────────────────────────────────────

  const finnhubKeyInput = document.getElementById('finnhub-key');
  const saveFinnhubBtn  = document.getElementById('save-finnhub-btn');

  if (finnhubKeyInput && localStorage.getItem('finnhub_api_key')) {
    finnhubKeyInput.value = localStorage.getItem('finnhub_api_key');
  }

  saveFinnhubBtn?.addEventListener('click', () => {
    const key = finnhubKeyInput?.value?.trim();
    if (key) {
      localStorage.setItem('finnhub_api_key', key);
      updateSourcePills();
      saveFinnhubBtn.textContent = '✓ Saved';
      setTimeout(() => { saveFinnhubBtn.textContent = 'Save Key'; }, 1500);
    } else {
      localStorage.removeItem('finnhub_api_key');
      updateSourcePills();
    }
  });

  // ── Log Purchase write-back config (Apps Script Web App URL + token) ──────

  const writeUrlInput   = document.getElementById('write-url');
  const writeTokenInput = document.getElementById('write-token');
  const saveWriteUrlBtn   = document.getElementById('save-write-url-btn');
  const saveWriteTokenBtn = document.getElementById('save-write-token-btn');

  if (writeUrlInput && localStorage.getItem('saved_write_url')) {
    writeUrlInput.value = localStorage.getItem('saved_write_url');
  }
  if (writeTokenInput && localStorage.getItem('write_token')) {
    writeTokenInput.value = localStorage.getItem('write_token');
  }

  saveWriteUrlBtn?.addEventListener('click', () => {
    const url = writeUrlInput?.value?.trim();
    if (url) {
      localStorage.setItem('saved_write_url', url);
      updateSourcePills();
      saveWriteUrlBtn.textContent = '✓ Saved';
      setTimeout(() => { saveWriteUrlBtn.textContent = 'Save URL'; }, 1500);
    } else {
      localStorage.removeItem('saved_write_url');
      updateSourcePills();
    }
  });

  saveWriteTokenBtn?.addEventListener('click', () => {
    const token = writeTokenInput?.value?.trim();
    if (token) {
      localStorage.setItem('write_token', token);
      updateSourcePills();
      saveWriteTokenBtn.textContent = '✓ Saved';
      setTimeout(() => { saveWriteTokenBtn.textContent = 'Save Token'; }, 1500);
    } else {
      localStorage.removeItem('write_token');
      updateSourcePills();
    }
  });

  // ── Clear all ────────────────────────────────────────────────────────────

  document.getElementById('clear-btn').addEventListener('click', () => {
    ['saved_sheet_id', 'finnhub_api_key', 'saved_write_url', 'write_token']
      .forEach(k => localStorage.removeItem(k));
    document.getElementById('sheet-id').value = '';
    if (finnhubKeyInput) finnhubKeyInput.value = '';
    if (writeUrlInput) writeUrlInput.value = '';
    if (writeTokenInput) writeTokenInput.value = '';
    globalSnapshotData = null;
    globalTransactionLog = [];
    selectedHistoryTickers.clear();
    insightsCache = { news: {}, recommendation: {}, earnings: {} };
    selectedInsightsTicker = null;
    updateSourcePills();
    alert('All links cleared. Resetting to demo data...');
    processData(Papa.parse(DEFAULT_CSV_DATA,      { header: true, skipEmptyLines: true }).data, 'active');
    processData(Papa.parse(DEFAULT_REALIZED_DATA, { header: true, skipEmptyLines: true }).data, 'realized');
    if (currentTab === 'history') renderHistoryTab();
    if (currentTab === 'insights') renderInsightsTab();
    if (currentTab === 'transactions') renderTransactionsTab();
  });

  // ── Refresh prices button ─────────────────────────────────────────────────

  const refreshBtn = document.getElementById('refresh-btn');
  if (refreshBtn) refreshBtn.addEventListener('click', refreshPrices);

  // ── Insights refresh button ───────────────────────────────────────────────

  document.getElementById('insights-refresh-btn')?.addEventListener('click', () => {
    loadInsightsData({ force: true }).then(() => {
      renderInsightsNews();
      renderInsightsRecommendation();
      renderEpsChart();
    });
  });

  // ── Log Purchase modal ──────────────────────────────────────────────────────

  document.getElementById('log-purchase-btn')?.addEventListener('click', openPurchaseModal);
  document.getElementById('purchase-modal-close')?.addEventListener('click', closePurchaseModal);
  document.getElementById('purchase-cancel-btn')?.addEventListener('click', closePurchaseModal);

  document.getElementById('purchase-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'purchase-modal-backdrop') closePurchaseModal();
  });

  document.addEventListener('keydown', (e) => {
    const backdrop = document.getElementById('purchase-modal-backdrop');
    if (e.key === 'Escape' && backdrop && !backdrop.classList.contains('hidden')) closePurchaseModal();
  });

  document.getElementById('purchase-form')?.addEventListener('submit', handlePurchaseSubmit);

  ['purchase-shares', 'purchase-total-cost', 'purchase-commission', 'purchase-currency'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', updatePurchasePreview);
  });

  document.getElementById('purchase-ticker')?.addEventListener('blur', () => {
    const tickerInput = document.getElementById('purchase-ticker');
    const ticker = tickerInput.value.trim().toUpperCase();
    tickerInput.value = ticker;

    const existing = globalActiveData.find(i => i.ticker.toUpperCase() === ticker);
    if (existing) {
      const currencySelect = document.getElementById('purchase-currency');
      if (currencySelect) currencySelect.value = existing.originalBase;

      const categorySelect = document.getElementById('purchase-category');
      if (categorySelect && [...categorySelect.options].some(o => o.value === existing.category)) {
        categorySelect.value = existing.category;
      }
    }
    updatePurchasePreview();
  });

  // ── Log Sale modal ────────────────────────────────────────────────────────

  document.getElementById('log-sale-btn')?.addEventListener('click', openSaleModal);
  document.getElementById('sale-modal-close')?.addEventListener('click', closeSaleModal);
  document.getElementById('sale-cancel-btn')?.addEventListener('click', closeSaleModal);

  document.getElementById('sale-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'sale-modal-backdrop') closeSaleModal();
  });

  document.addEventListener('keydown', (e) => {
    const backdrop = document.getElementById('sale-modal-backdrop');
    if (e.key === 'Escape' && backdrop && !backdrop.classList.contains('hidden')) closeSaleModal();
  });

  document.getElementById('sale-form')?.addEventListener('submit', handleSaleSubmit);

  document.getElementById('sale-ticker')?.addEventListener('change', updateSaleCurrencyAndHint);
  document.getElementById('sale-is-dividend')?.addEventListener('change', toggleDividendMode);

  ['sale-shares', 'sale-total-proceeds', 'sale-commission', 'sale-date'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', updateSalePreview);
  });

  // ── Date range buttons (Portfolio History tab) ─────────────────────────────
  // Scoped to #history-chart-section specifically — the Transaction Log
  // tab's Monthly/Yearly toggle below reuses the same .range-btn/
  // .date-range-group classes for matching visual style, and a plain
  // `.range-btn` selector here would wrongly intercept clicks on it too
  // (clobbering activeHistoryRange with undefined).

  document.querySelectorAll('#history-chart-section .range-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      document.querySelectorAll('#history-chart-section .range-btn').forEach(b => b.classList.remove('active'));
      e.currentTarget.classList.add('active');
      activeHistoryRange = e.currentTarget.dataset.range;
      if (currentTab === 'history') renderHistoryChart();
    });
  });

  // ── Monthly/Yearly toggle (Transaction Log tab) ────────────────────────────

  document.querySelectorAll('#txn-view-toggle .range-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      document.querySelectorAll('#txn-view-toggle .range-btn').forEach(b => b.classList.remove('active'));
      e.currentTarget.classList.add('active');
      txnChartView = e.currentTarget.dataset.view;

      const yearFilter = document.getElementById('txn-year-filter');
      if (yearFilter) yearFilter.classList.toggle('hidden', txnChartView === 'yearly');

      const chartTitle = document.getElementById('txn-chart-title');
      if (chartTitle) {
        chartTitle.textContent = txnChartView === 'yearly'
          ? 'Yearly Cash Flow — Buy vs Sell'
          : 'Monthly Cash Flow — Buy vs Sell';
      }

      renderTxnMonthlyChart(globalTransactionLog);
    });
  });

  // ── Table column sorting ──────────────────────────────────────────────────

  // Delegated, because the grouped Positions tables are rebuilt on every
  // render — a listener bound once at load would miss them. Grouped tables
  // carry data-sort-table="table-active" so they share the flat table's sort.
  document.addEventListener('click', (e) => {
    const th = e.target.closest('th.sortable');
    if (!th) return;
    const table      = th.closest('table');
    const column     = th.getAttribute('data-sort');
    const tableId    = table.dataset.sortTable || table.id;
    const isRealized = tableId === 'table-realized';
    const isTxnLog   = tableId === 'table-transactions';
    // "% port" sorts the same as market value — weight isn't stored per row.
    const key        = column === 'weight' ? 'totalMktVal' : column;

    if (currentSort.column === column && currentSort.table === tableId) {
      currentSort.direction = currentSort.direction === 'asc' ? 'desc' : 'asc';
    } else {
      currentSort.column    = column;
      currentSort.direction = 'asc';
      currentSort.table     = tableId;
    }

    document.querySelectorAll(`#${tableId} th.sortable`).forEach(h => h.classList.remove('sort-asc', 'sort-desc'));
    document.querySelectorAll(`#${tableId} th.sortable[data-sort="${column}"]`)
      .forEach(h => h.classList.add(currentSort.direction === 'asc' ? 'sort-asc' : 'sort-desc'));

    const dataTarget = isTxnLog ? globalTransactionLog : (isRealized ? globalRealizedData : globalActiveData);
    dataTarget.sort((a, b) => {
      let valA = a[key], valB = b[key];
      if (key === 'date') { valA = new Date(valA).getTime() || 0; valB = new Date(valB).getTime() || 0; }
      if (typeof valA === 'string' && typeof valB === 'string') {
        valA = valA.toLowerCase(); valB = valB.toLowerCase();
        if (valA < valB) return currentSort.direction === 'asc' ? -1 : 1;
        if (valA > valB) return currentSort.direction === 'asc' ?  1 : -1;
        return 0;
      }
      valA = valA || 0; valB = valB || 0;
      return currentSort.direction === 'asc' ? valA - valB : valB - valA;
    });

    if (isTxnLog) transactionsPage = 1; else if (isRealized) realizedPage = 1; else activePage = 1;

    // renderDashboard (not renderTables directly) so Realized keeps its
    // year filter applied after a sort.
    if (isTxnLog) renderTransactionTable(dataTarget);
    else renderDashboard();
  });

  // ── Initial data load ─────────────────────────────────────────────────────

  const savedSheetId = localStorage.getItem('saved_sheet_id');

  if (savedSheetId) {
    document.getElementById('sheet-id').value = savedSheetId;
    fetchRemoteCSV(buildSheetCsvUrl(savedSheetId, SHEET_ACTIVE_TAB),       'active');
    fetchRemoteCSV(buildSheetCsvUrl(savedSheetId, SHEET_REALIZED_TAB),     'realized');
    fetchRemoteCSV(buildSheetCsvUrl(savedSheetId, SHEET_SNAPSHOT_TAB),     'snapshot');
    fetchRemoteCSV(buildSheetCsvUrl(savedSheetId, SHEET_TRANSACTIONS_TAB), 'transactions');
  } else {
    processData(Papa.parse(DEFAULT_CSV_DATA,      { header: true, skipEmptyLines: true }).data, 'active',   false);
    processData(Papa.parse(DEFAULT_REALIZED_DATA, { header: true, skipEmptyLines: true }).data, 'realized', false);
  }
});

// ── Remote CSV Fetch ──────────────────────────────────────────────────────────

function fetchRemoteCSV(url, targetTab) {
  const loader = document.getElementById('loading');
  if (loader) {
    loader.querySelector('p').textContent = `Fetching ${targetTab.toUpperCase()} data...`;
    loader.classList.remove('hidden');
  }
  const liveUrl = url + (url.includes('?') ? '&' : '?') + 'nocache=' + Date.now();
  fetch(liveUrl)
    .then(res => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    })
    .then(text => {
      // Sheets exports unused blank columns to the right as "","" — Papa
      // mis-parses that header and swallows the first data row into a
      // garbage column name. Strip trailing blank columns before parsing.
      const cleaned = stripTrailingBlankColumns(text);
      const results = Papa.parse(cleaned, { header: true, skipEmptyLines: true });
      if (results.data?.length > 0) {
        if (targetTab === 'snapshot') handleSnapshotData(results.data);
        else processData(results.data, targetTab);
      } else {
        if (loader) loader.classList.add('hidden');
        alert(`The CSV for ${targetTab} returned no valid rows.`);
      }
    })
    .catch(error => {
      if (loader) loader.classList.add('hidden');
      alert(`Error fetching ${targetTab} CSV.\n${error.message}`);
    });
}

// Removes trailing empty quoted fields ("") from every line of a CSV.
// Only touches empty fields at the end of a line, so values containing
// commas inside quotes are never affected.
function stripTrailingBlankColumns(csvText) {
  return csvText
    .split(/\r?\n/)
    .map(line => line.replace(/(,"")+$/, ''))
    .join('\n');
}

// ── Snapshot Data Handler ────────────────────────────────────────────────────

function handleSnapshotData(rows) {
  globalSnapshotData = processSnapshotData(rows);
  selectedHistoryTickers.clear();
  const loader = document.getElementById('loading');
  if (loader) loader.classList.add('hidden');
  if (currentTab === 'history') renderHistoryTab();
}

// Pivot flat CSV rows into { dates[], tickers[], series{}, prices{}, shares{} } for charting
function processSnapshotData(rows) {
  const dateMap    = {};
  const priceMap   = {};
  const sharesMap  = {};
  const tickerSet  = new Set();

  rows.forEach(row => {
    const date           = (findValue(row, ['date']) || '').trim();
    const ticker         = (findValue(row, ['ticker', 'symbol']) || '').trim().toUpperCase();
    const totalUSD       = parseNum(findValue(row, ['total value']));
    const portfolioTotal = parseNum(findValue(row, ['portfolio total']));
    const priceUSD       = parseNum(findValue(row, ['price usd', 'price', 'unit price', 'close price', 'close']));
    const sharesCount    = parseNum(findValue(row, ['shares', 'share', 'qty', 'quantity']));

    if (!date || !ticker) return;
    tickerSet.add(ticker);
    if (!dateMap[date])   dateMap[date]   = {};
    if (!priceMap[date])  priceMap[date]  = {};
    if (!sharesMap[date]) sharesMap[date] = {};

    dateMap[date][ticker]      = totalUSD;
    dateMap[date]['__TOTAL__'] = portfolioTotal;
    priceMap[date][ticker]     = priceUSD;
    sharesMap[date][ticker]    = sharesCount;
  });

  const dates   = Object.keys(dateMap).sort();
  const tickers = [...tickerSet].sort();

  const series = { '__TOTAL__': dates.map(d => dateMap[d]['__TOTAL__'] || 0) };
  tickers.forEach(t => { series[t] = dates.map(d => dateMap[d][t] || 0); });

  const prices = {};
  const shares = {};
  tickers.forEach(t => {
    prices[t] = dates.map(d => priceMap[d]?.[t]  || 0);
    shares[t] = dates.map(d => sharesMap[d]?.[t] || 0);
  });

  return { dates, tickers, series, prices, shares };
}

// Slice snapshot data to the selected date range
function filterByRange(data, range) {
  if (range === 'All' || !data.dates.length) return data;
  const now    = new Date();
  const cutoff = new Date(now);
  if (range === '1W') cutoff.setDate(now.getDate() - 7);
  else if (range === '1M') cutoff.setMonth(now.getMonth() - 1);
  else if (range === '3M') cutoff.setMonth(now.getMonth() - 3);

  const cutoffStr = cutoff.toISOString().split('T')[0];
  const indices   = data.dates.map((d, i) => d >= cutoffStr ? i : -1).filter(i => i >= 0);

  const sliceMap = (obj) => Object.fromEntries(
    Object.entries(obj || {}).map(([k, v]) => [k, indices.map(i => v[i])])
  );

  return {
    dates:   indices.map(i => data.dates[i]),
    tickers: data.tickers,
    series:  sliceMap(data.series),
    prices:  sliceMap(data.prices),
    shares:  sliceMap(data.shares),
  };
}

// ── Active Portfolio Data Processing ─────────────────────────────────────────

async function processData(data, targetTab, showLoader = true) {
  const loader = document.getElementById('loading');
  if (showLoader && loader) {
    loader.querySelector('p').textContent = `Processing ${targetTab.toUpperCase()} data...`;
    loader.classList.remove('hidden');
  }

  const processedData = [];

  // ── ACTIVE PORTFOLIO ──────────────────────────────────────────────────────
  if (targetTab === 'active') {
    const allTickers = data.map(row => {
      const rawTicker = findValue(row, ['ticker', 'symbol', 'name']) || 'UNKNOWN';
      const currency  = (findValue(row, ['currency', 'base']) || 'USD').trim().toUpperCase();
      return normalizeTicker(rawTicker, currency);
    });

    const pricesDict = await fetchLivePrices(allTickers);
    updateLastRefreshed();

    for (const row of data) {
      const rawTicker   = findValue(row, ['ticker', 'symbol', 'name']) || 'UNKNOWN';
      const rowCurrency = (findValue(row, ['currency', 'base']) || 'USD').trim().toUpperCase();
      const cleanTicker = normalizeTicker(rawTicker, rowCurrency);

      const shares     = parseNum(findValue(row, ['share', 'qty', 'quantity']));
      let totalCostVal = parseNum(findValue(row, ['total cost price', 'total cost value', 'total cost', 'cost price', 'purchase']));

      const dictData = pricesDict[cleanTicker];
      let dataSource = dictData?.source || '';
      let mktPrice   = dictData?.price || 0;
      let stockName  = dictData?.name  || nameOf(cleanTicker);
      let dayChangePct = dictData?.changePct;

      if (mktPrice === 0) {
        // Sheet-provided price (e.g. the "Live Price" column the Apps Script
        // backend keeps fresh for SGX tickers).
        mktPrice   = parseNum(findValue(row, ['live price', 'market price', 'current price', 'googlefinance']));
        dataSource = mktPrice > 0 ? 'Yahoo' : dataSource;
        dayChangePct = undefined;
      }

      if (rowCurrency === 'SGD' && currentSgdRate > 0) {
        totalCostVal /= currentSgdRate;
        mktPrice     /= currentSgdRate;
      }

      const costPrice  = shares > 0 ? totalCostVal / shares : 0;
      const totalMktVal = shares * mktPrice;
      const profit      = totalMktVal - totalCostVal;
      const profitPct   = totalCostVal > 0 ? (profit / totalCostVal) * 100 : 0;

      processedData.push({
        ticker: rawTicker, stockName,
        category: findValue(row, ['category', 'sector', 'type']) || 'Other',
        shares, costPrice, totalCost: totalCostVal, mktPrice, totalMktVal, profit, profitPct, dayChangePct,
        source: dataSource, originalBase: rowCurrency
      });
    }

    globalActiveData = processedData;
    activePage = 1;
    if (currentTab === 'active') renderDashboard();
    // If the user already switched to Insights before this (async) load
    // resolved, renderInsightsTab()'s first pass would have built the
    // ticker filter and fetched news against an empty globalActiveData —
    // re-running it now that holdings actually exist fixes both the
    // filter (was stuck showing only "All My Holdings") and the news feed
    // (was stuck fetching for zero tickers), without needing the user to
    // leave and re-enter the tab.
    if (currentTab === 'insights') renderInsightsTab();
  }

  // ── REALIZED HISTORY ──────────────────────────────────────────────────────
  else if (targetTab === 'realized') {
    for (const row of data) {
      const rawTicker   = findValue(row, ['ticker', 'symbol', 'name']) || 'UNKNOWN';
      const rowCurrency = (findValue(row, ['currency', 'base']) || 'USD').trim().toUpperCase();
      const stockName   = nameOf(normalizeTicker(rawTicker, rowCurrency));

      // 'type' is read separately so it doesn't bleed into the category lookup
      const rawType = findValue(row, ['type', 'return type', 'income type', 'transaction type']) || '';
      const type    = rawType.toLowerCase().includes('div') ? 'Dividend' : 'Trade';

      const category = findValue(row, ['category', 'sector']) || 'Other';
      const shares   = parseNum(findValue(row, ['shares sold', 'share', 'qty', 'quantity']));
      const date     = findValue(row, ['date', 'closed', 'time']) || 'Historical';

      let totalBuyCost   = 0;
      let totalSellPrice = 0;
      let sellPrice      = 0;
      let commission     = 0;
      let profit         = 0;
      let profitPct      = 0;

      if (type === 'Dividend') {
        // Dividend rows: profit = cash received, no buy/sell cost basis
        profit    = parseNum(findValue(row, ['profit', 'realized profit', 'dividend', 'income', 'payout', 'amount', 'cash']));
        profitPct = parseNum(findValue(row, ['% of profit', 'profit %', 'yield', 'yield %', 'return']));
      } else {
        // Trade rows: derive profit from buy/sell/commission
        totalBuyCost   = parseNum(findValue(row, ['total buy cost', 'buy cost', 'cost']));
        totalSellPrice = parseNum(findValue(row, ['total sell price', 'sell price', 'proceeds', 'sell']));
        sellPrice      = parseNum(findValue(row, ['transacted price', 'transaction price', 'transacted']));
        commission     = parseNum(findValue(row, ['commission', 'fee']));

        profit = parseNum(findValue(row, ['profit', 'realized profit', 'profits']));
        if (profit === 0 && totalSellPrice > 0) profit = totalSellPrice - totalBuyCost - commission;

        profitPct = parseNum(findValue(row, ['% of profit', 'profit %', 'return', 'gain %', 'gain']));
        if (profitPct === 0 && totalBuyCost > 0) profitPct = (profit / totalBuyCost) * 100;
      }

      if (rowCurrency === 'SGD' && currentSgdRate > 0) {
        profit         /= currentSgdRate;
        totalBuyCost   /= currentSgdRate;
        totalSellPrice /= currentSgdRate;
        sellPrice      /= currentSgdRate;
        commission     /= currentSgdRate;
      }

      processedData.push({
        date, ticker: rawTicker, stockName, category, type, shares,
        profit, profitPct,
        totalCost: totalBuyCost, totalSell: totalSellPrice,
        sellPrice, commission,
        originalBase: rowCurrency
      });
    }

    globalRealizedData = sortRealizedByDateDesc(processedData);
    selectedRealizedYear = 'All';
    selectedRealizedMonth = currentMonthKey();
    realizedPage = 1;
    if (currentTab === 'realized') renderDashboard();
    else if (currentTab === 'active') renderSummaryStrip(false);
  }

  // ── TRANSACTION LOG ───────────────────────────────────────────────────────
  // A flat audit trail of every logged Buy/Sell (dividends excluded) —
  // independent of Active Holdings' cost-basis merging and Realized
  // History's closed-trade accounting. Mirrors the Realized History branch
  // above but with its own fields (no category; adds a per-transaction
  // Total Amount).
  else if (targetTab === 'transactions') {
    for (const row of data) {
      const rawTicker   = findValue(row, ['ticker', 'symbol', 'name']) || 'UNKNOWN';
      const rowCurrency = (findValue(row, ['currency', 'base']) || 'USD').trim().toUpperCase();
      const stockName   = nameOf(normalizeTicker(rawTicker, rowCurrency));

      const rawType = findValue(row, ['type']) || '';
      const type    = rawType.toLowerCase().includes('sell') ? 'Sell' : 'Buy';

      const date   = findValue(row, ['date']) || 'Unknown';
      const shares = parseNum(findValue(row, ['shares', 'share', 'qty', 'quantity']));

      let price       = parseNum(findValue(row, ['transacted price', 'transaction price', 'price']));
      let commission  = parseNum(findValue(row, ['commission', 'fee']));
      let totalAmount = parseNum(findValue(row, ['total amount', 'total']));

      // Older rows (or a hand-edited sheet) might be missing Total Amount —
      // derive it the same way the backend computes it: cash paid (Buy,
      // fees included) or net cash received (Sell, fees deducted).
      if (!totalAmount) {
        totalAmount = type === 'Buy' ? (shares * price) + commission : (shares * price) - commission;
      }

      if (rowCurrency === 'SGD' && currentSgdRate > 0) {
        price       /= currentSgdRate;
        commission  /= currentSgdRate;
        totalAmount /= currentSgdRate;
      }

      processedData.push({
        date, ticker: rawTicker, stockName, type, shares,
        price, commission, totalAmount,
        originalBase: rowCurrency
      });
    }

    globalTransactionLog = sortRealizedByDateDesc(processedData);
    selectedTxnYear = 'All';
    selectedTxnMonth = currentMonthKey();
    transactionsPage = 1;
    if (currentTab === 'transactions') renderTransactionsTab();
    else if (currentTab === 'active') renderSummaryStrip(false);
  }

  if (loader) loader.classList.add('hidden');
}

// ── Log Purchase (write-back to Google Sheets) ───────────────────────────────

function openPurchaseModal() {
  const backdrop = document.getElementById('purchase-modal-backdrop');
  if (!backdrop) return;

  document.getElementById('purchase-form')?.reset();
  document.getElementById('purchase-commission').value = 0;
  document.getElementById('purchase-date').value = new Date().toISOString().split('T')[0];
  hidePurchaseError();
  populatePurchaseCategorySelect();
  updatePurchasePreview();

  backdrop.classList.remove('hidden');
  document.getElementById('purchase-ticker')?.focus();
}

function closePurchaseModal() {
  document.getElementById('purchase-modal-backdrop')?.classList.add('hidden');
}

function hidePurchaseError() {
  const box = document.getElementById('purchase-modal-error');
  if (!box) return;
  box.classList.add('hidden');
  box.textContent = '';
}

function showPurchaseError(message) {
  const box = document.getElementById('purchase-modal-error');
  if (!box) return;
  box.textContent = message;
  box.classList.remove('hidden');
}

function populatePurchaseCategorySelect() {
  const select = document.getElementById('purchase-category');
  if (!select) return;

  const categories = [...new Set(globalActiveData.map(i => i.category))]
    .filter(cat => cat && cat !== 'Other')
    .sort();

  select.innerHTML = '';
  categories.forEach(cat => {
    const opt = document.createElement('option');
    opt.value = cat;
    opt.textContent = cat;
    select.appendChild(opt);
  });

  const otherOpt = document.createElement('option');
  otherOpt.value = 'Other';
  otherOpt.textContent = 'Other';
  select.appendChild(otherOpt);
}

// Effective cost/share preview — formatted in the purchase's OWN selected
// currency, independent of the dashboard's USD/SGD display toggle.
function updatePurchasePreview() {
  const preview = document.getElementById('purchase-preview');
  if (!preview) return;

  const shares     = parseFloat(document.getElementById('purchase-shares').value) || 0;
  const totalCost  = parseFloat(document.getElementById('purchase-total-cost').value) || 0;
  const commission = parseFloat(document.getElementById('purchase-commission').value) || 0;
  const currency   = document.getElementById('purchase-currency').value;

  const combined = totalCost + commission;
  if (shares <= 0 || combined <= 0) {
    preview.textContent = 'Enter shares and total cost to see the effective cost/share.';
    return;
  }

  const effective = combined / shares;
  const formatted = new Intl.NumberFormat('en-US', {
    style: 'currency', currency, minimumFractionDigits: 2
  }).format(effective);
  preview.innerHTML = `Effective Cost/Share (incl. fees): <strong>${formatted}</strong>`;
}

async function handlePurchaseSubmit(e) {
  e.preventDefault();
  hidePurchaseError();

  const ticker      = document.getElementById('purchase-ticker').value.trim().toUpperCase();
  const shares      = parseFloat(document.getElementById('purchase-shares').value);
  const totalCost   = parseFloat(document.getElementById('purchase-total-cost').value);
  const commission  = parseFloat(document.getElementById('purchase-commission').value) || 0;
  const currency    = document.getElementById('purchase-currency').value;
  const category    = document.getElementById('purchase-category').value;
  const date        = document.getElementById('purchase-date').value || new Date().toISOString().split('T')[0];

  if (!ticker || !(shares > 0) || !(totalCost > 0)) {
    showPurchaseError('Enter a ticker, a positive share count, and a positive total cost.');
    return;
  }

  const writeUrl   = localStorage.getItem('saved_write_url');
  const writeToken = localStorage.getItem('write_token');
  if (!writeUrl || !writeToken) {
    showPurchaseError('Set the Write Endpoint URL and Write Token in Data Sources first.');
    return;
  }

  const submitBtn = document.getElementById('purchase-submit-btn');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Logging...';

  try {
    const res = await fetch(writeUrl, {
      method: 'POST',
      // text/plain avoids a CORS preflight OPTIONS request, which Apps
      // Script Web Apps don't handle — the server parses this as JSON itself.
      // totalCost here is pre-fee; the backend adds commission itself when
      // merging into Active Holdings (see handleBuy's totalCostWithFees).
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        token: writeToken, ticker, shares, totalCost, commission, currency, category, date
      })
    });

    let body;
    try {
      body = await res.json();
    } catch (parseErr) {
      showPurchaseError('Google Sheets is temporarily unavailable — try again in a minute.');
      return;
    }

    if (!body.success) {
      const message = body.error === 'unauthorized'
        ? 'Unauthorized — check the write token in Data Sources.'
        : (body.error || 'Something went wrong recording this purchase.');
      showPurchaseError(message);
      return;
    }

    applyOptimisticPurchase(ticker, category, currency, body.shares, body.totalCost, { date, shares, totalCost, commission });
    closePurchaseModal();
    alert(`${ticker} recorded to Google Sheet. Local view updated — Sync Active later to confirm against the published CSV.`);

  } catch (err) {
    showPurchaseError("Couldn't reach Google Sheets — check your connection and try again.");
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Log Purchase';
  }
}

// Reconstructs raw-CSV-shaped rows from the current in-memory holdings and
// re-runs them through processData() — reuses the existing live-price fetch
// and enrichment logic instead of duplicating it, and keeps this local view
// in sync with what the server just wrote (server response is authoritative
// for the changed ticker's shares/totalCost, in its original currency).
// `txn` carries this specific transaction's own details (date, shares,
// pre-fee totalCost, commission) for the Transaction Log push below — the
// server response only echoes the MERGED Active Holdings totals, which
// can't be used to reconstruct a single transaction's price/commission.
function applyOptimisticPurchase(ticker, category, currency, serverShares, serverTotalCost, txn) {
  const rawRows = globalActiveData.map(item => ({
    Ticker: item.ticker,
    Category: item.category,
    'Total Cost Price': item.originalBase === 'SGD' && currentSgdRate > 0
      ? item.totalCost * currentSgdRate
      : item.totalCost,
    Shares: item.shares,
    Currency: item.originalBase,
  }));

  const idx = rawRows.findIndex(r => r.Ticker.toUpperCase() === ticker.toUpperCase());
  if (idx >= 0) {
    rawRows[idx] = {
      ...rawRows[idx],
      'Total Cost Price': serverTotalCost,
      Shares: serverShares,
      Category: category,
      Currency: currency,
    };
  } else {
    rawRows.push({
      Ticker: ticker, Category: category, 'Total Cost Price': serverTotalCost,
      Shares: serverShares, Currency: currency,
    });
  }

  processData(rawRows, 'active');

  let priceUSD = txn.totalCost / txn.shares, commissionUSD = txn.commission,
      totalAmountUSD = txn.totalCost + txn.commission;
  if (currency === 'SGD' && currentSgdRate > 0) {
    priceUSD       /= currentSgdRate;
    commissionUSD  /= currentSgdRate;
    totalAmountUSD /= currentSgdRate;
  }

  globalTransactionLog.push({
    date: txn.date, ticker, stockName: nameOf(normalizeTicker(ticker, currency)),
    type: 'Buy', shares: txn.shares, price: priceUSD, commission: commissionUSD,
    totalAmount: totalAmountUSD, originalBase: currency,
  });
  sortRealizedByDateDesc(globalTransactionLog);
  transactionsPage = 1;

  if (currentTab === 'transactions') renderTransactionsTab();
}

// ── Log Sale (write-back to Google Sheets) ───────────────────────────────────

function openSaleModal() {
  const backdrop = document.getElementById('sale-modal-backdrop');
  if (!backdrop) return;

  if (globalActiveData.length === 0) {
    alert('No active holdings to sell.');
    return;
  }

  document.getElementById('sale-form')?.reset();
  document.getElementById('sale-commission').value = 0;
  document.getElementById('sale-date').value = new Date().toISOString().split('T')[0];
  hideSaleError();
  populateSaleTickerSelect();
  updateSaleCurrencyAndHint();
  toggleDividendMode(); // resets fields/labels to match the reset (unchecked) checkbox state

  backdrop.classList.remove('hidden');
  document.getElementById('sale-ticker')?.focus();
}

// Swaps the modal between "Sale" and "Dividend" shape: dividends don't
// involve shares sold or commission (they're cash income, not a disposal),
// so those fields hide and the amount/date fields relabel accordingly.
function toggleDividendMode() {
  const isDividend = document.getElementById('sale-is-dividend').checked;

  document.getElementById('sale-shares-field')?.classList.toggle('hidden', isDividend);
  document.getElementById('sale-commission-field')?.classList.toggle('hidden', isDividend);

  // A hidden-but-required field silently blocks native form submission
  // (the browser can't focus it to report validity), so the required flag
  // has to travel with the hidden state, not just visibility.
  const sharesInput = document.getElementById('sale-shares');
  if (sharesInput) sharesInput.required = !isDividend;

  const proceedsLabel = document.getElementById('sale-total-proceeds-label');
  if (proceedsLabel) proceedsLabel.textContent = isDividend ? 'Dividend Amount' : 'Total Sell Proceeds (pre-fee)';

  const dateLabel = document.getElementById('sale-date-label');
  if (dateLabel) dateLabel.textContent = isDividend ? 'Payout Date' : 'Sale Date';

  const title = document.getElementById('sale-modal-title');
  if (title) title.textContent = isDividend ? 'Log Dividend' : 'Log Sale';

  const submitBtn = document.getElementById('sale-submit-btn');
  if (submitBtn) submitBtn.textContent = isDividend ? 'Log Dividend' : 'Log Sale';

  updateSalePreview();
}

function closeSaleModal() {
  document.getElementById('sale-modal-backdrop')?.classList.add('hidden');
}

function hideSaleError() {
  const box = document.getElementById('sale-modal-error');
  if (!box) return;
  box.classList.add('hidden');
  box.textContent = '';
}

function showSaleError(message) {
  const box = document.getElementById('sale-modal-error');
  if (!box) return;
  box.textContent = message;
  box.classList.remove('hidden');
}

function populateSaleTickerSelect() {
  const select = document.getElementById('sale-ticker');
  if (!select) return;

  const holdings = [...globalActiveData].sort((a, b) => a.ticker.localeCompare(b.ticker));

  select.innerHTML = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.disabled = true;
  placeholder.selected = true;
  placeholder.textContent = 'Select a holding…';
  select.appendChild(placeholder);

  holdings.forEach(item => {
    const opt = document.createElement('option');
    opt.value = item.ticker;
    const sharesLabel = item.shares.toLocaleString(undefined, { maximumFractionDigits: 4 });
    opt.textContent = `${item.ticker} — ${sharesLabel} shares held`;
    select.appendChild(opt);
  });
}

function updateSaleCurrencyAndHint() {
  const select        = document.getElementById('sale-ticker');
  const currencyField = document.getElementById('sale-currency');
  const sharesField    = document.getElementById('sale-shares');
  if (!select || !currencyField || !sharesField) return;

  const ticker  = select.value.trim().toUpperCase();
  const holding = globalActiveData.find(i => i.ticker.toUpperCase() === ticker);

  if (holding) {
    currencyField.value = holding.originalBase;
    sharesField.max = holding.shares;
  } else {
    currencyField.value = '';
    sharesField.removeAttribute('max');
  }

  updateSalePreview();
}

// Estimated realized P&L preview — formatted in the SOLD HOLDING'S OWN
// currency, independent of the dashboard's USD/SGD display toggle, mirroring
// updatePurchasePreview(). Cost basis is reconstructed back into the
// holding's original currency since globalActiveData stores USD-normalized
// values (see applyOptimisticPurchase's identical reconstruction).
function updateSalePreview() {
  const preview = document.getElementById('sale-preview');
  if (!preview) return;

  const ticker  = document.getElementById('sale-ticker').value.trim().toUpperCase();
  const holding = globalActiveData.find(i => i.ticker.toUpperCase() === ticker);

  if (document.getElementById('sale-is-dividend').checked) {
    const amount = parseFloat(document.getElementById('sale-total-proceeds').value) || 0;
    const date   = document.getElementById('sale-date').value;
    if (!holding || amount <= 0) {
      preview.textContent = 'Select a holding and enter the dividend amount to see a preview.';
      return;
    }
    const formatted = new Intl.NumberFormat('en-US', {
      style: 'currency', currency: holding.originalBase, minimumFractionDigits: 2
    }).format(amount);

    // Yield on cost — cost basis reconstructed into the holding's own
    // currency the same way updateSalePreview's Sale branch does, since
    // costPrice is stored USD-normalized in globalActiveData.
    const costPriceOriginal = holding.originalBase === 'SGD' && currentSgdRate > 0
      ? holding.costPrice * currentSgdRate
      : holding.costPrice;
    const costBasisOriginal = costPriceOriginal * holding.shares;
    const yieldPct = costBasisOriginal > 0 ? (amount / costBasisOriginal) * 100 : 0;

    preview.innerHTML = `Dividend: <strong class="profit-positive">${formatted}</strong> · Yield on Cost: <strong class="profit-positive">${yieldPct.toFixed(2)}%</strong>${date ? ` on ${date}` : ''}`;
    return;
  }

  const shares        = parseFloat(document.getElementById('sale-shares').value) || 0;
  const totalProceeds = parseFloat(document.getElementById('sale-total-proceeds').value) || 0;
  const commission    = parseFloat(document.getElementById('sale-commission').value) || 0;

  if (!holding || shares <= 0 || totalProceeds <= 0) {
    preview.textContent = 'Select a holding and enter shares/proceeds to see the realized P&L.';
    return;
  }

  const costPriceOriginal = holding.originalBase === 'SGD' && currentSgdRate > 0
    ? holding.costPrice * currentSgdRate
    : holding.costPrice;

  const costBasisRemoved = costPriceOriginal * shares;
  const profit    = totalProceeds - costBasisRemoved - commission;
  const profitPct = costBasisRemoved > 0 ? (profit / costBasisRemoved) * 100 : 0;

  const cls  = profit >= 0 ? 'profit-positive' : 'profit-negative';
  const sign = profit >= 0 ? '+' : '';
  const formatted = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: holding.originalBase, minimumFractionDigits: 2
  }).format(profit);

  const EPS = 1e-6;
  const oversell = shares > holding.shares + EPS
    ? ` <span class="profit-negative">— exceeds ${holding.shares} shares held</span>`
    : '';

  preview.innerHTML = `Estimated Realized P&L: <strong class="${cls}">${sign}${formatted} (${sign}${profitPct.toFixed(2)}%)</strong>${oversell}`;
}

async function handleSaleSubmit(e) {
  e.preventDefault();
  hideSaleError();

  const isDividend = document.getElementById('sale-is-dividend').checked;
  const ticker      = document.getElementById('sale-ticker').value.trim().toUpperCase();
  const date        = document.getElementById('sale-date').value || new Date().toISOString().split('T')[0];

  const holding = globalActiveData.find(i => i.ticker.toUpperCase() === ticker);
  if (!holding) {
    showSaleError('Select a valid holding.');
    return;
  }

  const currency = holding.originalBase;
  const category = holding.category;

  let payload;
  if (isDividend) {
    const amount = parseFloat(document.getElementById('sale-total-proceeds').value);
    if (!(amount > 0)) {
      showSaleError('Enter a positive dividend amount.');
      return;
    }
    payload = { action: 'dividend', ticker, amount, currency, category, date };
  } else {
    const shares     = parseFloat(document.getElementById('sale-shares').value);
    const totalSell  = parseFloat(document.getElementById('sale-total-proceeds').value);
    const commission = parseFloat(document.getElementById('sale-commission').value) || 0;

    if (!(shares > 0) || !(totalSell > 0)) {
      showSaleError('Enter a positive share count and a positive total sell proceeds.');
      return;
    }

    const EPS = 1e-6;
    if (shares > holding.shares + EPS) {
      showSaleError(`Cannot sell ${shares} shares — only ${holding.shares} held.`);
      return;
    }

    payload = { action: 'sell', ticker, shares, totalSell, commission, currency, category, date };
  }

  const writeUrl   = localStorage.getItem('saved_write_url');
  const writeToken = localStorage.getItem('write_token');
  if (!writeUrl || !writeToken) {
    showSaleError('Set the Write Endpoint URL and Write Token in Data Sources first.');
    return;
  }
  payload.token = writeToken;

  const submitBtn = document.getElementById('sale-submit-btn');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Logging...';

  try {
    const res = await fetch(writeUrl, {
      method: 'POST',
      // text/plain avoids a CORS preflight OPTIONS request, which Apps
      // Script Web Apps don't handle — the server parses this as JSON itself.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload)
    });

    let body;
    try {
      body = await res.json();
    } catch (parseErr) {
      showSaleError('Google Sheets is temporarily unavailable — try again in a minute.');
      return;
    }

    if (!body.success) {
      const message = body.error === 'unauthorized'
        ? 'Unauthorized — check the write token in Data Sources.'
        : (body.error || `Something went wrong recording this ${isDividend ? 'dividend' : 'sale'}.`);
      showSaleError(message);
      return;
    }

    if (isDividend) {
      applyOptimisticDividend(ticker, category, currency, date, body);
      closeSaleModal();
      alert(`${ticker} dividend recorded to Google Sheet.`);
    } else {
      applyOptimisticSale(ticker, category, currency, date, body);
      closeSaleModal();
      alert(`${ticker} sale recorded to Google Sheet. Local view updated — Sync Active/Realized later to confirm against the published CSVs.`);
    }

  } catch (err) {
    showSaleError("Couldn't reach Google Sheets — check your connection and try again.");
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = isDividend ? 'Log Dividend' : 'Log Sale';
  }
}

// Mirrors applyOptimisticPurchase's rawRows reconstruction for the Active
// Holdings side, plus pushes a matching entry into globalRealizedData so the
// Realized History tab reflects the closed trade without a CSV resync. The
// realized profit/profitPct formula below intentionally matches the CSV
// fallback formula in processData() (profit = totalSell - totalBuyCost -
// commission) so a manually-logged sale and a later CSV-resynced view of the
// same trade agree.
function applyOptimisticSale(ticker, category, currency, date, serverResult) {
  const rawRows = globalActiveData.map(item => ({
    Ticker: item.ticker,
    Category: item.category,
    'Total Cost Price': item.originalBase === 'SGD' && currentSgdRate > 0
      ? item.totalCost * currentSgdRate
      : item.totalCost,
    Shares: item.shares,
    Currency: item.originalBase,
  }));

  const idx = rawRows.findIndex(r => r.Ticker.toUpperCase() === ticker.toUpperCase());
  if (idx >= 0) {
    if (serverResult.action === 'deleted') {
      rawRows.splice(idx, 1);
    } else {
      rawRows[idx] = {
        ...rawRows[idx],
        'Total Cost Price': serverResult.remainingCost,
        Shares: serverResult.remainingShares,
      };
    }
  }

  processData(rawRows, 'active');

  const sharesSold   = serverResult.sharesSold;
  const totalSell    = serverResult.totalSell;
  const commission   = serverResult.commission;
  const totalBuyCost = serverResult.costBasisRemoved;

  const profit    = totalSell - totalBuyCost - commission;
  const profitPct = totalBuyCost > 0 ? (profit / totalBuyCost) * 100 : 0;
  const sellPrice = sharesSold > 0 ? totalSell / sharesSold : 0;

  // USD-normalize exactly like processData()'s realized branch — profitPct
  // is a ratio and is deliberately NOT divided by currentSgdRate.
  let profitUSD = profit, totalBuyCostUSD = totalBuyCost, totalSellUSD = totalSell,
      sellPriceUSD = sellPrice, commissionUSD = commission;
  if (currency === 'SGD' && currentSgdRate > 0) {
    profitUSD       /= currentSgdRate;
    totalBuyCostUSD /= currentSgdRate;
    totalSellUSD    /= currentSgdRate;
    sellPriceUSD    /= currentSgdRate;
    commissionUSD   /= currentSgdRate;
  }

  globalRealizedData.push({
    date, ticker, stockName: nameOf(normalizeTicker(ticker, currency)),
    category, type: 'Trade', shares: sharesSold,
    profit: profitUSD, profitPct,
    totalCost: totalBuyCostUSD, totalSell: totalSellUSD,
    sellPrice: sellPriceUSD, commission: commissionUSD,
    originalBase: currency,
  });
  sortRealizedByDateDesc(globalRealizedData);
  realizedPage = 1;

  globalTransactionLog.push({
    date, ticker, stockName: nameOf(normalizeTicker(ticker, currency)),
    type: 'Sell', shares: sharesSold, price: sellPriceUSD, commission: commissionUSD,
    totalAmount: totalSellUSD - commissionUSD, originalBase: currency,
  });
  sortRealizedByDateDesc(globalTransactionLog);
  transactionsPage = 1;

  if (currentTab === 'realized') renderDashboard();
  if (currentTab === 'transactions') renderTransactionsTab();
}

// Dividends are cash income, not a disposal — they never touch Active
// Holdings (no share count or cost basis change), so unlike
// applyOptimisticSale this only ever appends to globalRealizedData.
function applyOptimisticDividend(ticker, category, currency, date, serverResult) {
  const amountUSD = currency === 'SGD' && currentSgdRate > 0
    ? serverResult.amount / currentSgdRate
    : serverResult.amount;

  globalRealizedData.push({
    date, ticker, stockName: nameOf(normalizeTicker(ticker, currency)),
    category, type: 'Dividend', shares: 0,
    // profitPct is a ratio (yield on cost), never currency-converted —
    // authoritative value computed server-side from the sheet's cost basis.
    profit: amountUSD, profitPct: serverResult.yieldPct || 0,
    totalCost: 0, totalSell: 0, sellPrice: 0, commission: 0,
    originalBase: currency,
  });
  sortRealizedByDateDesc(globalRealizedData);
  realizedPage = 1;

  if (currentTab === 'realized') renderDashboard();
  else if (currentTab === 'active') renderSummaryStrip(false);
}

// ── Realized: Yearly Summary + Monthly Breakdown ─────────────────────────────

const getRealizedYear = (dateStr) => {
  const d = new Date(dateStr);
  return isNaN(d.getTime()) ? 'Unknown' : d.getFullYear();
};

function computeYearlySummary(data) {
  const map = {};
  data.forEach(item => {
    const year = getRealizedYear(item.date);
    if (!map[year]) map[year] = { year, dividends: 0, tradeProfit: 0 };
    if (item.type === 'Dividend') {
      map[year].dividends += item.profit || 0;
    } else {
      map[year].tradeProfit += item.profit || 0;
    }
  });

  return Object.values(map)
    .map(y => ({ ...y, totalRealized: y.dividends + y.tradeProfit }))
    .sort((a, b) => a.year === 'Unknown' ? 1 : b.year === 'Unknown' ? -1 : b.year - a.year);
}

function renderYearlySummaryTable(data) {
  const tbody = document.getElementById('yearly-body');
  if (!tbody) return;

  tbody.innerHTML = '';
  computeYearlySummary(data).forEach(y => {
    const totalCls = y.totalRealized >= 0 ? 'profit-positive' : 'profit-negative';
    const totalSign = y.totalRealized >= 0 ? '+' : '';
    const tradeCls = y.tradeProfit >= 0 ? 'profit-positive' : 'profit-negative';
    const tradeSign = y.tradeProfit >= 0 ? '+' : '';
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="strong">${y.year}</td>
      <td class="num strong ${totalCls}">${totalSign}${formatCurrency(y.totalRealized)}</td>
      <td class="num">${formatCurrency(y.dividends)}</td>
      <td class="num ${tradeCls}">${tradeSign}${formatCurrency(y.tradeProfit)}</td>
    `;
    tbody.appendChild(tr);
  });
}

function renderYearFilter(data) {
  const container = document.getElementById('year-filter');
  if (!container) return;
  container.innerHTML = '';

  const years = [...new Set(data.map(item => getRealizedYear(item.date)))]
    .filter(y => y !== 'Unknown')
    .sort((a, b) => b - a);

  const select = document.createElement('select');
  select.id        = 'year-select';
  select.className = 'ticker-select';

  const allOpt = document.createElement('option');
  allOpt.value       = 'All';
  allOpt.textContent = 'All Years';
  select.appendChild(allOpt);

  years.forEach(year => {
    const opt = document.createElement('option');
    opt.value       = year;
    opt.textContent = year;
    select.appendChild(opt);
  });

  select.value = selectedRealizedYear;

  // Drives only the Monthly breakdown chart — the table and summary follow
  // the page-level month picker instead.
  select.addEventListener('change', () => {
    selectedRealizedYear = select.value === 'All' ? 'All' : Number(select.value);
    renderMonthlyChart(globalRealizedData);
  });

  container.appendChild(select);
}

function computeMonthlyBreakdown(data, year) {
  const dividends   = new Array(12).fill(0);
  const tradeProfit = new Array(12).fill(0);

  data.forEach(item => {
    const d = new Date(item.date);
    if (isNaN(d.getTime())) return;
    if (year !== 'All' && d.getFullYear() !== year) return;

    const month = d.getMonth();
    if (item.type === 'Dividend') dividends[month]   += item.profit || 0;
    else                          tradeProfit[month] += item.profit || 0;
  });

  return { dividends, tradeProfit };
}

function renderMonthlyChart(data) {
  if (typeof Chart === 'undefined') return;
  const canvas = document.getElementById('monthlyChart');
  if (!canvas) return;
  if (monthlyChartInstance) monthlyChartInstance.destroy();

  const { dividends, tradeProfit } = computeMonthlyBreakdown(data, selectedRealizedYear);

  monthlyChartInstance = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: {
      labels: MONTH_LABELS,
      datasets: [
        { label: 'Closed Trade Profit', data: tradeProfit, backgroundColor: CHART_BRAND, borderRadius: 4, maxBarThickness: 28 },
        { label: 'Dividends',           data: dividends,   backgroundColor: '#7FA7D6', borderRadius: 4, maxBarThickness: 28 },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', labels: { usePointStyle: true, pointStyle: 'circle', padding: 20 } },
        tooltip: {
          backgroundColor: 'rgba(15,23,42,0.95)', titleColor: '#fff', bodyColor: '#e2e8f0',
          borderColor: 'rgba(255,255,255,0.1)', borderWidth: 1, padding: 12,
          callbacks: { label: (ctx) => ` ${ctx.dataset.label}: ${formatCurrency(ctx.raw)}` }
        }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: CHART_TICK } },
        y: { grid: { color: CHART_GRID }, ticks: { color: CHART_TICK, callback: (val) => formatAxisValue(val) } }
      }
    }
  });
}

// ── Transaction Log: Overview + Monthly Cash Flow + Table ────────────────────

const getTxnYear = (dateStr) => {
  const d = new Date(dateStr);
  return isNaN(d.getTime()) ? 'Unknown' : d.getFullYear();
};

// 'YYYY-MM' sorts/compares correctly as a plain string (zero-padded month),
// which is all the Transaction Log table's month filter needs it for.
const getTxnMonthKey = (dateStr) => {
  const d = new Date(dateStr);
  return isNaN(d.getTime()) ? 'Unknown' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

const formatTxnMonthLabel = (monthKey) => {
  const [year, month] = monthKey.split('-').map(Number);
  return `${MONTH_LABELS[month - 1]} ${year}`;
};

// "Bought"/"Sold" totals are each transaction's own totalAmount (cash paid
// incl. fees for a Buy, net cash received after fees for a Sell — see
// processData()'s 'transactions' branch and applyOptimisticPurchase/Sale).
// Net Invested = Bought − Sold: positive means net money went INTO the
// portfolio this month, negative means net money came OUT (sold more than
// bought) — directly answers "did I put in money this month?".
const inMonth     = (dateStr, monthKey) => monthKey === 'All' || getTxnMonthKey(dateStr) === monthKey;
const periodLabel = (monthKey) => monthKey === 'All' ? 'All months' : formatTxnMonthLabel(monthKey);

function computeMonthCashFlow(data, monthKey) {
  let bought = 0, sold = 0;
  data.forEach(item => {
    if (!inMonth(item.date, monthKey)) return;
    if (item.type === 'Buy') bought += item.totalAmount || 0;
    else                     sold   += item.totalAmount || 0;
  });
  return { bought, sold, net: bought - sold };
}

// The Overview's "Net invested" figure always means the current month,
// whatever the Activity page's picker is set to.
const computeThisMonthCashFlow = (data) => computeMonthCashFlow(data, currentMonthKey());

function renderThisMonthStat(data) {
  const { bought, sold, net } = computeMonthCashFlow(data, selectedTxnMonth);
  const period = periodLabel(selectedTxnMonth);

  const boughtEl = document.getElementById('txn-bought-value');
  const soldEl    = document.getElementById('txn-sold-value');
  const netEl     = document.getElementById('txn-net-value');
  const netBadge  = document.getElementById('txn-net-badge');
  if (!boughtEl || !soldEl || !netEl || !netBadge) return;

  document.getElementById('txn-bought-label').textContent = `Bought · ${period}`;
  document.getElementById('txn-sold-label').textContent   = `Sold · ${period}`;
  document.getElementById('txn-net-label').textContent    = `Net invested · ${period}`;
  document.getElementById('txn-table-title').textContent  = `Transaction log · ${period}`;

  boughtEl.textContent = formatCurrency(bought);
  soldEl.textContent   = formatCurrency(sold);
  netEl.textContent    = signedCcy(net);
  netEl.className      = `stat-value ${toneOf(net)}`;
  netBadge.textContent = net >= 0 ? 'Net money in' : 'Net money out';
  netBadge.className   = `stat-sub ${toneOf(net)}`;
}

// Month picker shared by Activity and Realized P&L. Options are every
// Year+Month present in the data plus the current month — so the default is
// always selectable, even before anything's been logged this month.
function renderMonthSelect(containerId, selectId, dates, selected, onChange) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = '';

  const keys = new Set(dates.map(d => getTxnMonthKey(d)).filter(k => k !== 'Unknown'));
  keys.add(currentMonthKey());

  const select = document.createElement('select');
  select.id        = selectId;
  select.className = 'ticker-select';
  select.setAttribute('aria-label', 'Filter by month');

  [['All', 'All months'], ...[...keys].sort((a, b) => b.localeCompare(a)).map(k => [k, formatTxnMonthLabel(k)])]
    .forEach(([value, label]) => {
      const opt = document.createElement('option');
      opt.value       = value;
      opt.textContent = label;
      select.appendChild(opt);
    });

  select.value = selected;
  select.addEventListener('change', () => onChange(select.value));
  container.appendChild(select);
}

function renderRealizedMonthFilter(data) {
  renderMonthSelect('realized-month-filter', 'realized-month-select', data.map(i => i.date), selectedRealizedMonth, (value) => {
    selectedRealizedMonth = value;
    realizedPage = 1;
    renderDashboard();
  });
}

function renderTxnYearFilter(data) {
  const container = document.getElementById('txn-year-filter');
  if (!container) return;
  container.innerHTML = '';

  const years = [...new Set(data.map(item => getTxnYear(item.date)))]
    .filter(y => y !== 'Unknown')
    .sort((a, b) => b - a);

  const select = document.createElement('select');
  select.id        = 'txn-year-select';
  select.className = 'ticker-select';

  const allOpt = document.createElement('option');
  allOpt.value       = 'All';
  allOpt.textContent = 'All Years';
  select.appendChild(allOpt);

  years.forEach(year => {
    const opt = document.createElement('option');
    opt.value       = year;
    opt.textContent = year;
    select.appendChild(opt);
  });

  select.value = selectedTxnYear;

  select.addEventListener('change', () => {
    selectedTxnYear = select.value === 'All' ? 'All' : Number(select.value);
    renderTxnMonthlyChart(globalTransactionLog);
  });

  container.appendChild(select);
}

function renderTxnMonthFilter(data) {
  renderMonthSelect('txn-month-filter', 'txn-month-select', data.map(i => i.date), selectedTxnMonth, (value) => {
    selectedTxnMonth = value;
    transactionsPage = 1;
    renderThisMonthStat(globalTransactionLog);
    renderTransactionTable(globalTransactionLog);
  });
}

function computeTxnMonthlyCashFlow(data, year) {
  const bought = new Array(12).fill(0);
  const sold   = new Array(12).fill(0);

  data.forEach(item => {
    const d = new Date(item.date);
    if (isNaN(d.getTime())) return;
    if (year !== 'All' && d.getFullYear() !== year) return;

    const month = d.getMonth();
    if (item.type === 'Buy') bought[month] += item.totalAmount || 0;
    else                     sold[month]   += item.totalAmount || 0;
  });

  return { bought, sold };
}

// One bar per calendar year (cumulative Buy/Sell totals across every month
// in that year) — the "Yearly" half of the Monthly/Yearly toggle, so the
// same chart can answer "how much did I invest in 2025 overall?" without
// having to add up 12 monthly bars by eye.
function computeTxnYearlyCashFlow(data) {
  const map = {};
  data.forEach(item => {
    const year = getTxnYear(item.date);
    if (year === 'Unknown') return;
    if (!map[year]) map[year] = { bought: 0, sold: 0 };
    if (item.type === 'Buy') map[year].bought += item.totalAmount || 0;
    else                     map[year].sold   += item.totalAmount || 0;
  });

  const years = Object.keys(map).map(Number).sort((a, b) => a - b);
  return {
    years,
    bought: years.map(y => map[y].bought),
    sold:   years.map(y => map[y].sold),
  };
}

function renderTxnMonthlyChart(data) {
  if (typeof Chart === 'undefined') return;
  const canvas = document.getElementById('txnMonthlyChart');
  if (!canvas) return;
  if (txnMonthlyChartInstance) txnMonthlyChartInstance.destroy();

  let labels, bought, sold;
  if (txnChartView === 'yearly') {
    const yearly = computeTxnYearlyCashFlow(data);
    labels = yearly.years.map(String);
    bought = yearly.bought;
    sold   = yearly.sold;
  } else {
    const monthly = computeTxnMonthlyCashFlow(data, selectedTxnYear);
    labels = MONTH_LABELS;
    bought = monthly.bought;
    sold   = monthly.sold;
  }

  txnMonthlyChartInstance = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Bought', data: bought, backgroundColor: CHART_BRAND, borderRadius: 4, maxBarThickness: 28 },
        { label: 'Sold',   data: sold,   backgroundColor: '#7FA7D6',  borderRadius: 4, maxBarThickness: 28 },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', labels: { usePointStyle: true, pointStyle: 'circle', padding: 20 } },
        tooltip: {
          backgroundColor: 'rgba(15,23,42,0.95)', titleColor: '#fff', bodyColor: '#e2e8f0',
          borderColor: 'rgba(255,255,255,0.1)', borderWidth: 1, padding: 12,
          callbacks: { label: (ctx) => ` ${ctx.dataset.label}: ${formatCurrency(ctx.raw)}` }
        }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: CHART_TICK } },
        y: { grid: { color: CHART_GRID }, ticks: { color: CHART_TICK, callback: (val) => formatAxisValue(val) } }
      }
    }
  });
}

function renderTransactionTable(data) {
  const tbody = document.getElementById('transactions-body');
  const empty = document.getElementById('transactions-empty');
  const emptyTitle = document.getElementById('transactions-empty-title');
  const emptySub   = document.getElementById('transactions-empty-sub');
  const table = document.getElementById('table-transactions')?.closest('.table-container');
  if (!tbody) return;

  // `data` is always the full (sorted) log — filtering by the month
  // dropdown happens here, not at the call site, so it applies consistently
  // whether this was triggered by a sort-column click, a page change, or a
  // fresh render from renderTransactionsTab().
  const filtered = selectedTxnMonth === 'All'
    ? data
    : data.filter(item => getTxnMonthKey(item.date) === selectedTxnMonth);

  if (empty) empty.classList.toggle('hidden', filtered.length > 0);
  if (table) table.classList.toggle('hidden', filtered.length === 0);
  if (filtered.length === 0 && data.length > 0) {
    if (emptyTitle) emptyTitle.textContent = `No transactions in ${formatTxnMonthLabel(selectedTxnMonth)}.`;
    if (emptySub)   emptySub.textContent   = 'Pick a different month above, or "All Months" to see everything.';
  } else {
    if (emptyTitle) emptyTitle.textContent = 'No transactions logged yet.';
    if (emptySub)   emptySub.textContent   = 'Use + Log Purchase / + Log Sale on the Active Portfolio tab — every entry appends here automatically.';
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  transactionsPage = Math.min(transactionsPage, totalPages);
  const pageData = filtered.slice((transactionsPage - 1) * PAGE_SIZE, transactionsPage * PAGE_SIZE);

  renderPagination('transactions-pagination', filtered.length, transactionsPage, (newPage) => {
    transactionsPage = newPage;
    renderTransactionTable(data);
  });

  tbody.innerHTML = '';
  pageData.forEach(item => {
    const isBuy = item.type === 'Buy';
    const typeBadge = `<span class="type-badge ${isBuy ? 'buy' : 'sell'}">${item.type}</span>`;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="mobile-date">${escapeHtml(item.date)}</td>
      <td>${typeBadge}</td>
      <td class="ticker-cell"><div class="sym">
        <span class="sym-ticker">${escapeHtml(item.ticker)}</span>
        <span class="sym-name">${escapeHtml(item.stockName)}</span>
      </div></td>
      <td><span class="currency-badge ${item.originalBase === 'SGD' ? 'sgd' : 'usd'}">${escapeHtml(item.originalBase)}</span></td>
      <td class="num">${item.shares.toLocaleString()}</td>
      <td class="num">${formatCurrency(item.price)}</td>
      <td class="num">${item.commission > 0 ? formatCurrency(item.commission) : '–'}</td>
      <td class="num strong">${formatCurrency(item.totalAmount)}</td>
    `;
    tbody.appendChild(tr);
  });
}

function renderTransactionsTab() {
  renderThisMonthStat(globalTransactionLog);
  renderTxnYearFilter(globalTransactionLog);
  renderTxnMonthFilter(globalTransactionLog);
  renderTxnMonthlyChart(globalTransactionLog);
  renderTransactionTable(globalTransactionLog);
}

// ── Dashboard Rendering ───────────────────────────────────────────────────────

// ── Account summary strip (Overview / Realized P&L) ─────────────────────────

const toneOf    = (n) => n > 0 ? 'pos' : n < 0 ? 'neg' : '';
const signedCcy = (n) => `${n >= 0 ? '+' : '−'}${formatCurrency(Math.abs(n))}`;
const arrowPct  = (p) => `${p >= 0 ? '▲' : '▼'} ${Math.abs(p).toFixed(2)}%`;

// Fills one of the five #stat-N cells; passing no label hides the cell.
function setStat(n, { label, value = '–', sub = '', tone = '', subTone = '' } = {}) {
  const box = document.getElementById(`stat-${n}`);
  if (!box) return;
  if (!label) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  box.querySelector('.stat-label').textContent = label;
  const valueEl = box.querySelector('.stat-value');
  valueEl.textContent = value;
  valueEl.className   = `stat-value ${tone}`;
  const subEl = box.querySelector('.stat-sub');
  subEl.textContent = sub;
  subEl.className   = `stat-sub ${subTone}`;
}

// Today's P&L from Finnhub's per-quote day change. Holdings priced from the
// sheet's Live Price column (non-US) carry no day change, so they're left
// out rather than counted as flat.
function computeDayPnl(holdings) {
  let dayPnl = 0, coveredMv = 0, covered = 0;
  holdings.forEach(item => {
    const d = item.dayChangePct;
    if (!hasChangePct(d) || !(item.totalMktVal > 0)) return;
    const prev = item.totalMktVal / (1 + d / 100);
    dayPnl    += item.totalMktVal - prev;
    coveredMv += item.totalMktVal;
    covered++;
  });
  const base = coveredMv - dayPnl;
  return { dayPnl, pct: base > 0 ? (dayPnl / base) * 100 : 0, covered };
}

function renderSummaryStrip(isRealized) {
  const thisYear = new Date().getFullYear();
  const realizedThisYear = globalRealizedData
    .filter(item => getRealizedYear(item.date) === thisYear)
    .reduce((sum, item) => sum + (item.profit || 0), 0);

  if (isRealized) {
    const period = periodLabel(selectedRealizedMonth);
    const rows   = globalRealizedData.filter(item => inMonth(item.date, selectedRealizedMonth));
    let dividendTotal = 0, tradeProfitTotal = 0, tradeCostTotal = 0, trades = 0, dividends = 0;
    rows.forEach(item => {
      if (item.type === 'Dividend') {
        dividendTotal += item.profit || 0;
        dividends++;
      } else {
        tradeProfitTotal += item.profit    || 0;
        tradeCostTotal   += item.totalCost || 0;
        trades++;
      }
    });
    const totalRealized = dividendTotal + tradeProfitTotal;
    const overallReturn = tradeCostTotal > 0 ? (totalRealized    / tradeCostTotal) * 100 : 0;
    const tradeReturn   = tradeCostTotal > 0 ? (tradeProfitTotal / tradeCostTotal) * 100 : 0;
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

    setStat(1, { label: `Realized P&L · ${period}`, value: signedCcy(totalRealized), tone: toneOf(totalRealized),
                 sub: tradeCostTotal > 0 ? `${arrowPct(overallReturn)} on cost` : `${rows.length} ${rows.length === 1 ? 'entry' : 'entries'}`,
                 subTone: tradeCostTotal > 0 ? toneOf(overallReturn) : '' });
    setStat(2, { label: `Closed-trade P&L · ${period}`, value: signedCcy(tradeProfitTotal), tone: toneOf(tradeProfitTotal),
                 sub: tradeCostTotal > 0 ? `${arrowPct(tradeReturn)} on cost` : plural(trades, 'trade'),
                 subTone: tradeCostTotal > 0 ? toneOf(tradeReturn) : '' });
    setStat(3, { label: `Dividends · ${period}`, value: signedCcy(dividendTotal), tone: toneOf(dividendTotal), sub: plural(dividends, 'payout') });
    setStat(4, { label: `Realized · ${thisYear} to date`, value: signedCcy(realizedThisYear), tone: toneOf(realizedThisYear), sub: 'Trades + dividends' });
    setStat(5);
    return;
  }

  let totalMv = 0, totalCost = 0, unrealized = 0;
  globalActiveData.forEach(item => {
    totalMv    += item.totalMktVal || 0;
    totalCost  += item.totalCost   || 0;
    unrealized += item.profit      || 0;
  });
  const unrealizedPct = totalCost > 0 ? (unrealized / totalCost) * 100 : 0;
  const day = computeDayPnl(globalActiveData);
  const month = computeThisMonthCashFlow(globalTransactionLog);
  const monthLabel = MONTH_LABELS[new Date().getMonth()];

  setStat(1, { label: 'Market value', value: formatCurrency(totalMv), sub: `Cost basis ${formatCurrency(totalCost)}` });
  setStat(2, day.covered > 0
    ? { label: "Day's P&L", value: signedCcy(day.dayPnl), tone: toneOf(day.dayPnl), sub: `${arrowPct(day.pct)} today`, subTone: toneOf(day.pct) }
    : { label: "Day's P&L", value: '–', sub: 'Needs live quotes (Finnhub key)' });
  setStat(3, { label: 'Unrealized P&L', value: signedCcy(unrealized), tone: toneOf(unrealized),
               sub: `${arrowPct(unrealizedPct)} on cost`, subTone: toneOf(unrealizedPct) });
  setStat(4, { label: `Realized P&L · ${thisYear}`, value: signedCcy(realizedThisYear), tone: toneOf(realizedThisYear), sub: 'Trades + dividends' });
  setStat(5, { label: `Net invested · ${monthLabel}`, value: signedCcy(month.net),
               sub: `Bought ${formatCurrency(month.bought)} · Sold ${formatCurrency(month.sold)}` });
}

function renderDashboard() {
  // When currency toggles on the history tab, just re-render the chart
  if (currentTab === 'history') { renderHistoryChart(); return; }
  // Insights has no currency-dependent content (EPS is reported in the
  // company's own currency, not converted anywhere else in the app either).
  if (currentTab === 'insights') return;
  // Transaction Log's amounts ARE currency-dependent (formatCurrency), so a
  // currency toggle needs its own full re-render, same as Active/Realized.
  if (currentTab === 'transactions') { renderTransactionsTab(); return; }

  const isRealized = currentTab === 'realized';
  const data = isRealized ? globalRealizedData : globalActiveData;

  const pageTitle    = document.getElementById('page-title');
  const pageSubtitle = document.getElementById('page-subtitle');
  if (pageTitle)    pageTitle.textContent    = isRealized ? 'Realized P&L' : 'Portfolio Overview';
  if (pageSubtitle) pageSubtitle.textContent = isRealized
    ? `Closed trades and dividends · values in ${activeCurrency}`
    : `All holdings · values in ${activeCurrency}`;
  document.getElementById('realized-period')?.classList.toggle('hidden', !isRealized);

  renderSummaryStrip(isRealized);

  const indicator = document.getElementById('data-source-indicator');
  if (indicator) {
    if (isRealized) {
      indicator.textContent = '· From your Realized History sheet';
    } else {
      const usedFinnhub = data.some(i => i.source === 'Finnhub');
      const usedYahoo   = data.some(i => i.source === 'Yahoo');
      const parts = [];
      if (usedFinnhub) parts.push(`<span style="color:${SOURCE_COLORS.Finnhub};">Finnhub</span>`);
      if (usedYahoo)   parts.push(`<span style="color:${SOURCE_COLORS.Yahoo};">Yahoo Finance</span>`);
      indicator.innerHTML = parts.length
        ? `· Prices: ${parts.join(' &amp; ')}`
        : '· Prices: from your sheet (no live quotes)';
    }
  }

  const realizedExtra   = document.getElementById('realized-extra');
  const portfolioContent = document.getElementById('portfolio-content');
  let tableData = data;

  if (isRealized) {
    if (realizedExtra) realizedExtra.classList.remove('hidden');
    portfolioContent?.classList.add('realized-mode');
    portfolioContent?.classList.remove('active-mode');
    renderYearlySummaryTable(data);
    renderYearFilter(data);
    renderRealizedMonthFilter(data);
    tableData = data.filter(item => inMonth(item.date, selectedRealizedMonth));
    renderMonthlyChart(data);
  } else {
    if (realizedExtra) realizedExtra.classList.add('hidden');
    portfolioContent?.classList.add('active-mode');
    portfolioContent?.classList.remove('realized-mode');
  }

  renderTables(tableData, isRealized);
  try { renderChart(tableData, isRealized); } catch (e) { console.error('Chart error', e); }
}

// ── Pagination ────────────────────────────────────────────────────────────────

// Rebuilds a Prev/Page X of Y/Next bar in `containerId`, hidden entirely
// when everything fits on one page. `onPageChange` receives the new page
// number directly (not a delta), and is expected to update the caller's
// page variable and re-render.
function renderPagination(containerId, totalItems, currentPage, onPageChange) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.innerHTML = '';

  const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
  if (totalPages <= 1) return;

  const prevBtn = document.createElement('button');
  prevBtn.className = 'page-btn';
  prevBtn.textContent = '‹ Prev';
  prevBtn.disabled = currentPage <= 1;
  prevBtn.addEventListener('click', () => onPageChange(currentPage - 1));

  const label = document.createElement('span');
  label.className = 'page-label';
  label.textContent = `Page ${currentPage} of ${totalPages}`;

  const nextBtn = document.createElement('button');
  nextBtn.className = 'page-btn';
  nextBtn.textContent = 'Next ›';
  nextBtn.disabled = currentPage >= totalPages;
  nextBtn.addEventListener('click', () => onPageChange(currentPage + 1));

  container.appendChild(prevBtn);
  container.appendChild(label);
  container.appendChild(nextBtn);
}

// ── Table Rendering ───────────────────────────────────────────────────────────

const ccyTag = (base) => base === 'SGD' ? '<span class="ccy-tag">SGD</span>' : '';
const plCls  = (n) => n >= 0 ? 'profit-positive' : 'profit-negative';
const plSign = (n) => n >= 0 ? '+' : '';

// Column set shared by the flat Positions table (static <thead> in
// index.html) and every grouped table built below — keep the two in sync.
const POSITION_COLUMNS = [
  { key: 'ticker',       label: 'Symbol',         num: false },
  { key: 'shares',       label: 'Qty',            num: true  },
  { key: 'costPrice',    label: 'Avg cost',       num: true  },
  { key: 'totalCost',    label: 'Cost basis',     num: true  },
  { key: 'mktPrice',     label: 'Last',           num: true  },
  { key: 'dayChangePct', label: 'Day chg',        num: true  },
  { key: 'totalMktVal',  label: 'Mkt value',      num: true  },
  { key: 'profit',       label: 'Unrealized P&L', num: true  },
  { key: 'weight',       label: '% port',         num: true  },
];

function positionRowHtml(item, totalMv) {
  const srcColor = SOURCE_COLORS[item.source] || 'var(--accent-red)';
  const weight   = totalMv > 0 ? (item.totalMktVal / totalMv) * 100 : 0;
  const dayCls   = hasChangePct(item.dayChangePct) ? plCls(item.dayChangePct) : '';
  return `
    <td class="ticker-cell"><div class="sym">
      <span class="sym-ticker">${escapeHtml(item.ticker)}${ccyTag(item.originalBase)}</span>
      <span class="sym-name">${escapeHtml(item.stockName)}</span>
    </div></td>
    <td class="num">${item.shares.toLocaleString()}</td>
    <td class="num">${formatCurrency(item.costPrice)}</td>
    <td class="num">${formatCurrency(item.totalCost)}</td>
    <td class="num">${formatCurrency(item.mktPrice)}${item.source ? `<span class="src" style="color:${srcColor}">${item.source}</span>` : ''}</td>
    <td class="num ${dayCls}">${formatChangePct(item.dayChangePct)}</td>
    <td class="num strong">${formatCurrency(item.totalMktVal)}</td>
    <td class="num ${plCls(item.profit)}">${plSign(item.profit)}${formatCurrency(item.profit)} <span class="sub-pct">(${plSign(item.profitPct)}${item.profitPct.toFixed(2)}%)</span></td>
    <td class="num">${weight.toFixed(1)}%</td>
  `;
}

function positionsHeadHtml() {
  return `<tr>${POSITION_COLUMNS.map(col => {
    const sorted = currentSort.table === 'table-active' && currentSort.column === col.key
      ? (currentSort.direction === 'asc' ? ' sort-asc' : ' sort-desc') : '';
    return `<th scope="col" data-sort="${col.key}" class="sortable${col.num ? ' num' : ''}${sorted}">${escapeHtml(col.label)}</th>`;
  }).join('')}</tr>`;
}

// Category groups ordered by market value (largest first); rows inside a
// group keep globalActiveData's current order, so column sorting still applies.
function groupPositionsByCategory(data) {
  const map = new Map();
  data.forEach(item => {
    const cat = item.category || 'Other';
    if (!map.has(cat)) map.set(cat, []);
    map.get(cat).push(item);
  });
  return [...map.entries()]
    .map(([category, items]) => ({ category, items, mv: items.reduce((s, i) => s + (i.totalMktVal || 0), 0) }))
    .sort((a, b) => b.mv - a.mv);
}

function renderGroupedPositions(groups, pageItems, totalMv) {
  const container = document.getElementById('positions-grouped');
  if (!container) return;
  const onPage = new Set(pageItems);

  container.innerHTML = groups.map(group => {
    const rows = group.items.filter(i => onPage.has(i));
    if (rows.length === 0) return '';

    // Subtotals cover the whole category, even when pagination splits it.
    const cost   = group.items.reduce((s, i) => s + (i.totalCost || 0), 0);
    const profit = group.items.reduce((s, i) => s + (i.profit    || 0), 0);
    const day    = computeDayPnl(group.items);
    const pct    = cost > 0 ? (profit / cost) * 100 : 0;
    const weight = totalMv > 0 ? (group.mv / totalMv) * 100 : 0;
    const count  = group.items.length;

    return `
      <div class="group">
        <div class="group-head">
          <h3 class="group-title">${escapeHtml(group.category)} <span>· ${count} position${count === 1 ? '' : 's'}</span></h3>
          <span class="group-meta">${weight.toFixed(1)}% of portfolio</span>
        </div>
        <div class="table-responsive table-frame">
          <table class="data-table positions-table" data-sort-table="table-active">
            <thead>${positionsHeadHtml()}</thead>
            <tbody>${rows.map(item => `<tr>${positionRowHtml(item, totalMv)}</tr>`).join('')}</tbody>
            <tfoot>
              <tr>
                <td>${escapeHtml(group.category)} subtotal</td>
                <td class="num"><br></td>
                <td class="num"><br></td>
                <td class="num">${formatCurrency(cost)}</td>
                <td class="num"><br></td>
                <td class="num ${day.covered ? plCls(day.pct) : ''}">${day.covered ? formatChangePct(day.pct) : '–'}</td>
                <td class="num">${formatCurrency(group.mv)}</td>
                <td class="num ${plCls(profit)}">${plSign(profit)}${formatCurrency(profit)} <span class="sub-pct">(${plSign(pct)}${pct.toFixed(2)}%)</span></td>
                <td class="num">${weight.toFixed(1)}%</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;
  }).join('');
}

function renderTables(data, isRealized) {
  const tableActive    = document.getElementById('table-active');
  const tableRealized  = document.getElementById('table-realized');
  const headTitle      = document.getElementById('table-head-title');
  const grouped        = document.getElementById('positions-grouped');
  const flatWrap       = document.getElementById('positions-flat');
  const tools          = document.getElementById('positions-tools');
  const logPurchaseBtn = document.getElementById('log-purchase-btn');
  const logSaleBtn     = document.getElementById('log-sale-btn');

  if (logPurchaseBtn) logPurchaseBtn.classList.toggle('hidden', isRealized);
  if (logSaleBtn)     logSaleBtn.classList.toggle('hidden', isRealized);
  if (tools)          tools.classList.toggle('hidden', isRealized);

  const totalPages = Math.max(1, Math.ceil(data.length / PAGE_SIZE));
  if (isRealized) realizedPage = Math.min(realizedPage, totalPages);
  else            activePage   = Math.min(activePage,   totalPages);
  const page = isRealized ? realizedPage : activePage;

  renderPagination('portfolio-pagination', data.length, page, (newPage) => {
    if (isRealized) realizedPage = newPage; else activePage = newPage;
    renderTables(data, isRealized);
  });

  if (isRealized) {
    if (grouped) { grouped.innerHTML = ''; grouped.classList.add('hidden'); }
    flatWrap?.classList.remove('hidden');
    tableActive.classList.add('hidden');
    tableRealized.classList.remove('hidden');
    headTitle.innerHTML = `Closed trades &amp; dividends <span class="count">(${data.length})</span>`;

    const pageData = data.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const tbody = document.getElementById('realized-body');
    tbody.innerHTML = '';
    if (data.length === 0) {
      const msg = selectedRealizedMonth === 'All'
        ? 'No closed trades or dividends yet.'
        : `No closed trades or dividends in ${periodLabel(selectedRealizedMonth)}. Pick another month, or All months, above.`;
      tbody.innerHTML = `<tr><td colspan="10" class="empty-row">${escapeHtml(msg)}</td></tr>`;
    }
    pageData.forEach(item => {
      const profit     = item.profit || 0;
      const isDividend = item.type === 'Dividend';
      const typeBadge  = `<span class="type-badge ${isDividend ? 'dividend' : 'trade'}">${isDividend ? 'Dividend' : 'Trade'}</span>`;
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td class="mobile-date">${escapeHtml(item.date)}</td>
        <td class="ticker-cell"><div class="sym">
          <span class="sym-ticker">${escapeHtml(item.ticker)}${ccyTag(item.originalBase)}</span>
          <span class="sym-name">${escapeHtml(item.stockName)}</span>
        </div></td>
        <td><span class="category-badge">${escapeHtml(item.category)}</span></td>
        <td>${typeBadge}</td>
        <td><span class="currency-badge ${item.originalBase === 'SGD' ? 'sgd' : 'usd'}">${escapeHtml(item.originalBase)}</span></td>
        <td class="num">${item.shares > 0 ? item.shares.toLocaleString() : '–'}</td>
        <td class="num">${item.sellPrice > 0 ? formatCurrency(item.sellPrice) : '–'}</td>
        <td class="num">${item.commission > 0 ? formatCurrency(item.commission) : '–'}</td>
        <td class="num strong ${plCls(profit)}">${plSign(profit)}${formatCurrency(profit)}</td>
        <td class="num ${plCls(profit)}">${plSign(item.profitPct || 0)}${(item.profitPct || 0).toFixed(2)}%</td>
      `;
      tbody.appendChild(tr);
    });
    return;
  }

  tableRealized.classList.add('hidden');
  headTitle.innerHTML = `Positions <span class="count">(${data.length})</span>`;
  const totalMv = data.reduce((s, i) => s + (i.totalMktVal || 0), 0);

  if (positionsGroupBy === 'category') {
    // Paginate across the groups' display order, then regroup the page.
    const groups   = groupPositionsByCategory(data);
    const ordered  = groups.flatMap(g => g.items);
    const pageData = ordered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    flatWrap?.classList.add('hidden');
    tableActive.classList.add('hidden');
    grouped?.classList.remove('hidden');
    renderGroupedPositions(groups, pageData, totalMv);
    return;
  }

  if (grouped) { grouped.innerHTML = ''; grouped.classList.add('hidden'); }
  flatWrap?.classList.remove('hidden');
  tableActive.classList.remove('hidden');

  const pageData = data.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const tbody = document.getElementById('holdings-body');
  tbody.innerHTML = '';
  pageData.forEach(item => {
    const tr = document.createElement('tr');
    tr.innerHTML = positionRowHtml(item, totalMv);
    tbody.appendChild(tr);
  });
}

// ── Allocation Chart ──────────────────────────────────────────────────────────

function renderChart(data, isRealized) {
  const chartsSection   = document.getElementById('allocation-charts-section');
  const categorySection = document.getElementById('realized-allocation-chart');

  if (isRealized) {
    if (chartsSection) chartsSection.classList.add('hidden');
    if (categorySection) categorySection.classList.remove('hidden');
    renderCategoryAllocationChart(data);
  } else {
    if (categorySection) categorySection.classList.add('hidden');
    if (chartsSection) chartsSection.classList.remove('hidden');
    if (allocationChartInstance) { allocationChartInstance.destroy(); allocationChartInstance = null; }
    renderHoldingsHeatmap(data);
    renderDivergingChart(data);
  }
}

function renderCategoryAllocationChart(data) {
  if (typeof Chart === 'undefined') return;

  const allocations = {};
  data.forEach(item => {
    if (!allocations[item.category]) allocations[item.category] = 0;
    allocations[item.category] += toDisplayCurrency(item.totalSell || Math.abs(item.profit));
  });

  const labels = Object.keys(allocations);
  const values = Object.values(allocations);

  const canvas = document.getElementById('allocationChart');
  if (!canvas) return;
  if (allocationChartInstance) allocationChartInstance.destroy();

  const palette = [CHART_BRAND, CHART_BRAND_MID, CHART_BRAND_SOFT, '#2F5D8A', '#7FA7D6', '#D3E1F2'];

  allocationChartInstance = new Chart(canvas.getContext('2d'), {
    type: 'doughnut',
    data: {
      labels,
      datasets: [{ data: values, backgroundColor: palette.slice(0, Math.min(labels.length, palette.length)), borderColor: '#FFFFFF', borderWidth: 2, hoverOffset: 4 }]
    },
    options: {
      responsive: true, maintainAspectRatio: false, cutout: '75%',
      plugins: {
        legend: { position: 'bottom', labels: { padding: 20, usePointStyle: true, pointStyle: 'circle' } },
        tooltip: {
          backgroundColor: 'rgba(15,23,42,0.9)', titleColor: '#fff', bodyColor: '#e2e8f0',
          borderColor: 'rgba(255,255,255,0.1)', borderWidth: 1, padding: 12,
          callbacks: {
            label: (ctx) => {
              const total = ctx.chart.data.datasets[0].data.reduce((a, b) => a + b, 0);
              const pct   = total > 0 ? ((ctx.raw / total) * 100).toFixed(1) : 0;
              return ` ${ctx.label}: ${new Intl.NumberFormat('en-US', { style: 'currency', currency: activeCurrency === 'SGD' ? 'SGD' : 'USD', minimumFractionDigits: 2 }).format(ctx.raw)} (${pct}%)`;
            }
          }
        }
      }
    }
  });
}

// ── Cost % Basis vs Market Value % (Treemaps + Diverging Bar) ────────────────

function computeCostMarketBreakdown(data) {
  const totalCost = data.reduce((sum, item) => sum + (item.totalCost   || 0), 0);
  const totalMkt  = data.reduce((sum, item) => sum + (item.totalMktVal || 0), 0);

  return data
    .map(item => ({
      ticker:    item.ticker,
      stockName: item.stockName,
      costPct:   totalCost > 0 ? (item.totalCost   / totalCost) * 100 : 0,
      mktPct:    totalMkt  > 0 ? (item.totalMktVal  / totalMkt)  * 100 : 0,
    }))
    .sort((a, b) => b.mktPct - a.mktPct);
}

function computeHoldingsHeatmap(data) {
  const totalMkt = data.reduce((sum, item) => sum + (item.totalMktVal || 0), 0);

  return data
    .map(item => ({
      ticker:    item.ticker,
      stockName: item.stockName,
      price:     item.mktPrice,
      changePct: item.dayChangePct,
      mktPct:    totalMkt > 0 ? (item.totalMktVal / totalMkt) * 100 : 0,
    }))
    .sort((a, b) => b.mktPct - a.mktPct);
}

const hasChangePct = (v) => v !== null && v !== undefined && !isNaN(v);

// Finviz-style diverging scale: solid (not translucent) fills, muted near 0%,
// increasingly saturated/bright toward ±5%+.
function changeToColor(changePct) {
  if (!hasChangePct(changePct) || changePct === 0) return '#6B7685';
  const magnitude = Math.min(Math.abs(changePct), 5) / 5;
  const lightness = 24 + magnitude * 22;
  const hue       = changePct > 0 ? 152 : 2;
  return `hsl(${hue}, 62%, ${lightness}%)`;
}

function formatChangePct(changePct) {
  return hasChangePct(changePct) ? `${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}%` : '–';
}

// With `groups: [...]` set, the treemap plugin wraps each leaf's original
// object inside `_data.children[0]` (only the grouping key itself, e.g.
// `ticker`, gets hoisted onto `_data` directly) — this unwraps it.
const leafOf = (ctx) => ctx.raw._data.children?.[0] ?? ctx.raw._data;

function renderHoldingsHeatmap(data) {
  if (typeof Chart === 'undefined') return;
  const canvas = document.getElementById('holdingsHeatmapChart');
  if (!canvas) return;

  if (holdingsHeatmapInstance) { holdingsHeatmapInstance.destroy(); holdingsHeatmapInstance = null; }
  if (data.length === 0) return;

  const rows = computeHoldingsHeatmap(data);

  holdingsHeatmapInstance = new Chart(canvas.getContext('2d'), {
    type: 'treemap',
    data: {
      datasets: [{
        tree: rows.map(r => ({
          ticker: r.ticker, stockName: r.stockName, price: r.price, changePct: r.changePct, value: r.mktPct
        })),
        key: 'value',
        groups: ['ticker'],
        spacing: 2,
        borderWidth: 2,
        borderColor: '#FFFFFF',
        captions: { display: false },
        backgroundColor: (ctx) => {
          if (ctx.type !== 'data') return 'transparent';
          return changeToColor(leafOf(ctx).changePct);
        },
        labels: {
          display: true,
          color: '#f8fafc',
          font: (ctx) => {
            if (ctx.type !== 'data') return { size: 11, weight: '700' };
            const box = Math.min(ctx.raw.w || 0, ctx.raw.h || 0);
            return { size: Math.max(11, Math.min(22, box / 4.5)), weight: '700', family: "'Inter', sans-serif" };
          },
          formatter: (ctx) => {
            if (ctx.type !== 'data') return;
            const d = leafOf(ctx);
            const w = ctx.raw.w || 0, h = ctx.raw.h || 0;
            const lines = [d.ticker];
            if (h > 32) lines.push(formatChangePct(d.changePct));
            if (h > 52 && w > 70) lines.push(formatCurrency(d.price));
            return lines;
          }
        }
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: 'rgba(15,23,42,0.95)', titleColor: '#fff', bodyColor: '#e2e8f0',
          borderColor: 'rgba(255,255,255,0.1)', borderWidth: 1, padding: 12,
          callbacks: {
            title: (items) => items[0] ? leafOf(items[0]).stockName : '',
            label: (ctx) => {
              const d = leafOf(ctx);
              return [
                `Price: ${formatCurrency(d.price)}`,
                `Day Change: ${formatChangePct(d.changePct)}`,
                `Portfolio Weight: ${ctx.raw.v.toFixed(1)}%`
              ];
            }
          }
        }
      }
    }
  });
}

// Population-pyramid-style diverging bar: Cost % extends left, Market Value % extends right.
function renderDivergingChart(data) {
  if (typeof Chart === 'undefined') return;
  const wrapper = document.getElementById('diverging-wrapper');
  const canvas  = document.getElementById('divergingChart');
  if (!canvas) return;

  if (divergingChartInstance) { divergingChartInstance.destroy(); divergingChartInstance = null; }
  if (data.length === 0) return;

  // Reversed so the highest-weight holding renders at the top of the (bottom-up) horizontal bar axis.
  const rows = computeCostMarketBreakdown(data).slice().reverse();

  if (wrapper) wrapper.style.height = `${Math.max(220, rows.length * 34 + 60)}px`;

  divergingChartInstance = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: {
      labels: rows.map(r => r.ticker),
      datasets: [
        { label: 'Cost %',         data: rows.map(r => -r.costPct), backgroundColor: CHART_BRAND_SOFT, borderRadius: 4, maxBarThickness: 22 },
        { label: 'Market Value %', data: rows.map(r => r.mktPct),   backgroundColor: CHART_BRAND, borderRadius: 4, maxBarThickness: 22 },
      ]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'y', intersect: false },
      plugins: {
        legend: { position: 'top', labels: { usePointStyle: true, pointStyle: 'circle', padding: 20 } },
        tooltip: {
          backgroundColor: 'rgba(15,23,42,0.95)', titleColor: '#fff', bodyColor: '#e2e8f0',
          borderColor: 'rgba(255,255,255,0.1)', borderWidth: 1, padding: 12,
          callbacks: { label: (ctx) => ` ${ctx.dataset.label}: ${Math.abs(ctx.raw).toFixed(1)}%` }
        }
      },
      scales: {
        x: {
          grid: { color: CHART_GRID },
          ticks: { color: CHART_TICK, callback: (val) => `${Math.abs(val).toFixed(0)}%` }
        },
        y: {
          grid: { display: false },
          ticks: { color: CHART_TICK }
        }
      }
    }
  });
}

// ── History Tab ───────────────────────────────────────────────────────────────

function renderHistoryTab() {
  const hasData = globalSnapshotData && globalSnapshotData.dates.length > 0;

  document.getElementById('history-chart-section').classList.toggle('hidden', !hasData);
  document.getElementById('history-empty').classList.toggle('hidden', hasData);

  if (!hasData) return;

  renderTickerFilter();
  renderHistoryChart();
}

function renderTickerFilter() {
  const container = document.getElementById('ticker-filter');
  if (!container || !globalSnapshotData) return;
  container.innerHTML = '';

  const select = document.createElement('select');
  select.id        = 'ticker-select';
  select.className = 'ticker-select';

  const totalOpt = document.createElement('option');
  totalOpt.value       = '__TOTAL__';
  totalOpt.textContent = 'Total Portfolio';
  select.appendChild(totalOpt);

  globalSnapshotData.tickers.forEach(ticker => {
    const opt = document.createElement('option');
    opt.value       = ticker;
    opt.textContent = ticker;
    select.appendChild(opt);
  });

  // Restore previous single selection
  const prev = [...selectedHistoryTickers][0];
  if (prev) select.value = prev;

  select.addEventListener('change', () => {
    selectedHistoryTickers.clear();
    if (select.value !== '__TOTAL__') selectedHistoryTickers.add(select.value);
    renderHistoryChart();
  });

  container.appendChild(select);
}

function renderHistoryChart() {
  if (typeof Chart === 'undefined' || !globalSnapshotData) return;

  const filtered = filterByRange(globalSnapshotData, activeHistoryRange);
  const canvas   = document.getElementById('historyChart');
  if (!canvas) return;

  if (historyChartInstance) historyChartInstance.destroy();

  // Single-select: show only the chosen ticker (or total portfolio)
  const selectedTicker = [...selectedHistoryTickers][0] || null;
  const seriesKey  = selectedTicker || '__TOTAL__';
  const seriesData = filtered.series[seriesKey] || [];
  const label      = selectedTicker || 'Total Portfolio';
  const color      = selectedTicker
    ? CHART_COLORS[globalSnapshotData.tickers.indexOf(selectedTicker) % CHART_COLORS.length]
    : CHART_BRAND;

  // Day-over-day % change (null for first data point)
  const pctChanges = seriesData.map((v, i) => {
    if (i === 0) return null;
    const prev = seriesData[i - 1];
    return prev > 0 ? ((v - prev) / prev) * 100 : null;
  });

  // Per-date stock price and share count (only meaningful when a ticker is selected)
  const pricesAtDate = selectedTicker ? (filtered.prices?.[selectedTicker] || []) : [];
  const sharesAtDate = selectedTicker ? (filtered.shares?.[selectedTicker] || []) : [];

  historyChartInstance = new Chart(canvas.getContext('2d'), {
    type: 'line',
    data: {
      labels: filtered.dates,
      datasets: [{
        label,
        data: seriesData,
        borderColor: color,
        backgroundColor: selectedTicker ? 'transparent' : `${color}0f`,
        borderWidth: selectedTicker ? 2 : 3,
        pointRadius: 3,
        pointHoverRadius: 6,
        tension: 0,
        fill: !selectedTicker
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: {
          position: 'top',
          labels: { usePointStyle: true, pointStyle: 'circle', padding: 20 }
        },
        tooltip: {
          backgroundColor: 'rgba(15,23,42,0.95)',
          titleColor: '#fff',
          bodyColor: '#e2e8f0',
          borderColor: 'rgba(255,255,255,0.1)',
          borderWidth: 1,
          padding: 14,
          callbacks: {
            label: (ctx) => {
              const idx   = ctx.dataIndex;
              const pct   = pctChanges[idx];
              const lines = [` ${ctx.dataset.label}: ${formatCurrency(ctx.raw)}`];

              if (pct !== null) {
                const arrow = pct >= 0 ? '▲' : '▼';
                lines.push(` ${arrow} ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% vs prev day`);
              }

              const price  = pricesAtDate[idx];
              const shares = sharesAtDate[idx];
              if (price  > 0) lines.push(` Stock Price : ${formatCurrency(price)}`);
              if (shares > 0) lines.push(` Shares Held : ${shares.toLocaleString()}`);

              return lines;
            }
          }
        }
      },
      scales: {
        x: {
          grid: { color: CHART_GRID },
          ticks: { color: CHART_TICK, maxTicksLimit: 10, maxRotation: 0 }
        },
        y: {
          grid: { color: CHART_GRID },
          ticks: { color: CHART_TICK, callback: (val) => formatAxisValue(val) }
        }
      }
    }
  });

  renderHistoryMetrics(seriesData, pctChanges, color);
}

function renderHistoryMetrics(seriesData, pctChanges, color) {
  const container = document.getElementById('history-metrics');
  if (!container) return;

  const n = seriesData.length;
  if (n < 2) { container.innerHTML = ''; return; }

  const firstVal  = seriesData.find(v => v > 0) || seriesData[0];
  const lastVal   = seriesData[n - 1];
  const periodPct = firstVal > 0 ? ((lastVal - firstVal) / firstVal) * 100 : null;
  const lastPct   = pctChanges[n - 1];

  const fmtPct = (pct) => {
    if (pct === null || isNaN(pct)) return '–';
    return `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
  };
  const cls = (pct) => (pct === null || isNaN(pct)) ? '' : pct >= 0 ? 'metric-positive' : 'metric-negative';

  container.innerHTML = `
    <div class="history-metric-item">
      <span class="history-metric-label">Period Return</span>
      <span class="history-metric-value ${cls(periodPct)}">${fmtPct(periodPct)}</span>
    </div>
    <div class="history-metric-item">
      <span class="history-metric-label">Last Day Change</span>
      <span class="history-metric-value ${cls(lastPct)}">${fmtPct(lastPct)}</span>
    </div>
    <div class="history-metric-item">
      <span class="history-metric-label">Current Value</span>
      <span class="history-metric-value" style="color:${color}">${formatCurrency(lastVal)}</span>
    </div>
  `;
}

// ── Insights Tab ─────────────────────────────────────────────────────────────

function renderInsightsTab() {
  const hasKey = !!localStorage.getItem('finnhub_api_key');

  document.getElementById('insights-empty').classList.toggle('hidden', hasKey);
  document.getElementById('insights-controls-section').classList.toggle('hidden', !hasKey);
  document.getElementById('insights-news-section').classList.toggle('hidden', !hasKey);
  if (!hasKey) return;

  renderInsightsTickerFilter();

  const loadingEl = document.getElementById('insights-news-loading');
  if (loadingEl) loadingEl.classList.remove('hidden');

  loadInsightsData().then(() => {
    renderInsightsNews();
    renderInsightsRecommendation();
    renderEpsChart();
  });
}

function renderInsightsTickerFilter() {
  const container = document.getElementById('insights-ticker-filter');
  if (!container) return;
  container.innerHTML = '';

  const select = document.createElement('select');
  select.id = 'insights-ticker-select';
  select.className = 'ticker-select';

  const allOpt = document.createElement('option');
  allOpt.value = '__ALL__';
  allOpt.textContent = 'All My Holdings';
  select.appendChild(allOpt);

  const heldTickers = [...new Set(globalActiveData.map(item => normalizeTicker(item.ticker, item.originalBase)))].sort();
  heldTickers.forEach(ticker => {
    const opt = document.createElement('option');
    opt.value = ticker;
    opt.textContent = ticker;
    select.appendChild(opt);
  });

  select.value = selectedInsightsTicker && heldTickers.includes(selectedInsightsTicker) ? selectedInsightsTicker : '__ALL__';

  select.addEventListener('change', () => {
    selectedInsightsTicker = select.value === '__ALL__' ? null : select.value;
    loadInsightsData().then(() => {
      renderInsightsNews();
      renderInsightsRecommendation();
      renderEpsChart();
    });
  });

  container.appendChild(select);
}

function formatNewsDate(unixSeconds) {
  if (!unixSeconds) return '';
  return new Date(unixSeconds * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// Only allow http(s) URLs through to href/src — Finnhub is a trusted API,
// but this is external content and a cheap guard against a javascript:
// or data: URL slipping into a clickable link.
const safeUrl = (url) => /^https?:\/\//i.test(String(url || '')) ? url : '';

function buildNewsItemHtml(item, showTickerBadge) {
  const imgSrc = safeUrl(item.image);
  const thumb  = imgSrc
    ? `<img class="insights-news-thumb" src="${escapeHtml(imgSrc)}" alt="" onerror="this.remove()">`
    : '';
  const tickerBadge = showTickerBadge
    ? `<span>·</span><span class="category-badge">${escapeHtml(item._ticker)}</span>`
    : '';
  const href = safeUrl(item.url);
  const headline = href
    ? `<a class="insights-news-headline" href="${escapeHtml(href)}" target="_blank" rel="noopener">${escapeHtml(item.headline)}</a>`
    : `<span class="insights-news-headline">${escapeHtml(item.headline)}</span>`;

  return `
    <li class="insights-news-item">
      ${thumb}
      <div class="insights-news-body">
        ${headline}
        <div class="insights-news-meta">
          <span>${escapeHtml(item.source)}</span>
          <span>·</span>
          <span>${formatNewsDate(item.datetime)}</span>
          ${tickerBadge}
        </div>
      </div>
    </li>
  `;
}

function renderInsightsNews() {
  const list       = document.getElementById('insights-news-list');
  const topWrap    = document.getElementById('insights-news-top-wrap');
  const topList    = document.getElementById('insights-news-top-list');
  const moreHeading = document.getElementById('insights-news-more-heading');
  const emptyEl    = document.getElementById('insights-news-empty');
  const titleEl    = document.getElementById('insights-news-title');
  const loadingEl  = document.getElementById('insights-news-loading');
  if (!list || !topWrap || !topList || !moreHeading || !emptyEl || !titleEl) return;

  if (loadingEl) loadingEl.classList.add('hidden');

  const showTickerBadge = !selectedInsightsTicker;
  let items;
  if (selectedInsightsTicker) {
    titleEl.textContent = `Recent Company News — ${selectedInsightsTicker}`;
    items = (insightsCache.news[selectedInsightsTicker] || [])
      .map(item => ({ ...item, _ticker: selectedInsightsTicker }))
      .sort((a, b) => b.datetime - a.datetime);
  } else {
    titleEl.textContent = 'Recent Company News — All My Holdings';
    const tickers = [...new Set(globalActiveData.map(item => normalizeTicker(item.ticker, item.originalBase)))];
    const merged = [];
    tickers.forEach(ticker => {
      (insightsCache.news[ticker] || []).forEach(item => merged.push({ ...item, _ticker: ticker }));
    });
    merged.sort((a, b) => b.datetime - a.datetime);
    items = merged.slice(0, 50);
  }

  if (items.length === 0) {
    topWrap.classList.add('hidden');
    moreHeading.classList.add('hidden');
    list.innerHTML = '';
    emptyEl.textContent = selectedInsightsTicker
      ? `No recent news found for ${selectedInsightsTicker}.`
      : 'No recent news found.';
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');

  // "Top Stories" = most recent items from recognized major outlets (see
  // isMajorSource) — a source-reputation heuristic since Finnhub itself
  // doesn't score importance/relevance. Everything else follows below in
  // plain chronological order, with the Top Stories items excluded so
  // nothing is shown twice.
  const topStories = items.filter(item => isMajorSource(item.source)).slice(0, TOP_STORIES_LIMIT);
  const topKeys = new Set(topStories.map(item => item.id ?? item.url));
  const rest = items.filter(item => !topKeys.has(item.id ?? item.url));

  topWrap.classList.toggle('hidden', topStories.length === 0);
  topList.innerHTML = topStories.map(item => buildNewsItemHtml(item, showTickerBadge)).join('');

  moreHeading.classList.toggle('hidden', topStories.length === 0);
  list.innerHTML = rest.map(item => buildNewsItemHtml(item, showTickerBadge)).join('');
}

// Consensus = whichever bucket has the most analyst votes (mode of the
// distribution), defaulting to Hold on an all-zero/empty response.
function computeConsensusBucket(rec) {
  const buckets = [
    { key: 'strongBuy',  label: 'Strong Buy',  cls: 'strong-buy' },
    { key: 'buy',        label: 'Buy',         cls: 'buy' },
    { key: 'hold',       label: 'Hold',        cls: 'hold' },
    { key: 'sell',       label: 'Sell',        cls: 'sell' },
    { key: 'strongSell', label: 'Strong Sell', cls: 'strong-sell' },
  ];
  let top = buckets[2];
  buckets.forEach(b => { if ((rec[b.key] || 0) > (rec[top.key] || 0)) top = b; });
  return top;
}

function renderInsightsRecommendation() {
  const container = document.getElementById('insights-recommendation');
  const emptyEl    = document.getElementById('insights-recommendation-empty');
  if (!container || !emptyEl) return;

  if (!selectedInsightsTicker) {
    container.classList.add('hidden');
    emptyEl.textContent = 'Select a specific ticker to see analyst recommendation consensus.';
    emptyEl.classList.remove('hidden');
    return;
  }

  const rec = insightsCache.recommendation[selectedInsightsTicker];
  if (!rec) {
    container.classList.add('hidden');
    emptyEl.textContent = `No analyst recommendation data available for ${selectedInsightsTicker}.`;
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  container.classList.remove('hidden');

  const top = computeConsensusBucket(rec);
  const periodLabel = rec.period && !isNaN(new Date(rec.period))
    ? new Date(rec.period).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
    : '';

  container.innerHTML = `
    <div class="insights-consensus-row">
      <span class="history-metric-label">Consensus${periodLabel ? ` (${periodLabel})` : ''}</span>
      <span class="rec-badge ${top.cls}">${top.label}</span>
    </div>
    <div class="insights-rec-grid">
      <div class="history-metric-item">
        <span class="history-metric-label">Strong Buy</span>
        <span class="history-metric-value">${rec.strongBuy || 0}</span>
      </div>
      <div class="history-metric-item">
        <span class="history-metric-label">Buy</span>
        <span class="history-metric-value">${rec.buy || 0}</span>
      </div>
      <div class="history-metric-item">
        <span class="history-metric-label">Hold</span>
        <span class="history-metric-value">${rec.hold || 0}</span>
      </div>
      <div class="history-metric-item">
        <span class="history-metric-label">Sell</span>
        <span class="history-metric-value">${rec.sell || 0}</span>
      </div>
      <div class="history-metric-item">
        <span class="history-metric-label">Strong Sell</span>
        <span class="history-metric-value">${rec.strongSell || 0}</span>
      </div>
    </div>
  `;
}

const formatEps = (val) => (val === null || val === undefined || isNaN(val)) ? '–' : Number(val).toFixed(2);

function renderEpsChart() {
  const section = document.getElementById('insights-eps-section');
  const emptyEl  = document.getElementById('insights-eps-empty');
  const canvas   = document.getElementById('epsChart');
  if (!section || !emptyEl || !canvas) return;

  if (epsChartInstance) { epsChartInstance.destroy(); epsChartInstance = null; }

  if (!selectedInsightsTicker) {
    section.classList.add('hidden');
    emptyEl.textContent = 'Select a specific ticker to see its EPS trend.';
    emptyEl.classList.remove('hidden');
    return;
  }

  const earnings = insightsCache.earnings[selectedInsightsTicker] || [];
  if (earnings.length === 0 || typeof Chart === 'undefined') {
    section.classList.add('hidden');
    emptyEl.textContent = `No earnings data available for ${selectedInsightsTicker}.`;
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  section.classList.remove('hidden');

  epsChartInstance = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: {
      labels: earnings.map(e => `Q${e.quarter} ${e.year}`),
      datasets: [
        { label: 'Actual',   data: earnings.map(e => e.actual),   backgroundColor: CHART_BRAND, borderRadius: 4, maxBarThickness: 28 },
        { label: 'Estimate', data: earnings.map(e => e.estimate), backgroundColor: CHART_BRAND_SOFT, borderRadius: 4, maxBarThickness: 28 },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', labels: { usePointStyle: true, pointStyle: 'circle', padding: 20 } },
        tooltip: {
          backgroundColor: 'rgba(15,23,42,0.95)', titleColor: '#fff', bodyColor: '#e2e8f0',
          borderColor: 'rgba(255,255,255,0.1)', borderWidth: 1, padding: 12,
          callbacks: { label: (ctx) => ` ${ctx.dataset.label}: ${formatEps(ctx.raw)}` }
        }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: CHART_TICK } },
        y: { grid: { color: CHART_GRID }, ticks: { color: CHART_TICK, callback: (val) => formatEps(val) } }
      }
    }
  });
}
