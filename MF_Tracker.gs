function GETMF(schemeCode, field) {
  try {
    const url = "https://api.mfapi.in/mf/" + schemeCode + "/latest";
    const response = UrlFetchApp.fetch(url);
    const json = JSON.parse(response.getContentText());
    
    field = field.toLowerCase();
    
    if (field === "nav") return parseFloat(json.data[0].nav);
    if (field === "date") return json.data[0].date;
    if (field === "name") return json.meta.scheme_name;
    if (field === "house") return json.meta.fund_house;
    if (field === "category") return json.meta.scheme_category;
    
    return "Invalid Field";
  } catch (e) {
    return "Error: Check Scheme Code";
  }
}



function xnpv(rate, cashflows) {
  const first = cashflows[0].date;
  return cashflows.reduce(function(total, cf) {
    const years = (cf.date-first)/(365*24*60*60*1000);
    return total + cf.amount/Math.pow(1+rate, years);
  },0);
}

function dxnpv(rate, cashflows) {
  const first = cashflows[0].date;
  return cashflows.reduce(function(total, cf) {
    const years = (cf.date-first)/(365*24*60*60*1000);
    return total + (-years*cf.amount)/Math.pow(1+rate, years+1);
  },0);
}

function calculateXIRR(cashflows){
  if(cashflows.length<2) return 0;
  let rate=0.1;
  for(let i=0;i<100;i++){
    const f=xnpv(rate,cashflows);
    const df=dxnpv(rate,cashflows);
    if(Math.abs(df)<1e-10) break;
    const nr=rate-f/df;
    if(Math.abs(nr-rate)<1e-8) return nr;
    rate=nr;
  }
  return rate;
}


function doGet() {
  // --- CONFIGURATION ---
  const VERSION = "2.03"; // Hardcoded version number
  
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const ledgerSheet = ss.getSheetByName("Ledger");
  const liveSheet = ss.getSheetByName("stockLive");
  const watchlistSheet = ss.getSheetByName("WatchList");
  const othersSheet = ss.getSheetByName("Others");
  
  if (!ledgerSheet || !liveSheet) {
    return ContentService.createTextOutput(JSON.stringify({
      version: VERSION,
      error: "Required sheets (Ledger or stockLive) not found"
    })).setMimeType(ContentService.MimeType.JSON);
  }

  // Added ETF to the holdings object
  const holdings = { Stock: {}, MF: {}, ETF: {} };
  const transactions = [];

  // --- NEW: Portfolio analytics accumulators (Average Cost Method) ---
  // realizedProfit / realizedLoss: accumulated per-SELL gain/loss vs. average cost basis
  // sellPool: running "unreinvested cash" tracker used to derive cashWithdrawn
  let realizedProfit = 0;
  let realizedLoss = 0;
  let sellPool = 0;

  // 1. Process Ledger
  // 1. Process Ledger
const ledgerData = ledgerSheet.getDataRange().getValues();
ledgerData.shift(); // Remove headers

ledgerData.forEach(row => {

  const date = row[0];
  const type = row[1];
  const symbol = row[2];
  const name = row[3];
  const action = row[4];
  const units = parseFloat(row[5]) || 0;
  const amount = parseFloat(row[7]) || 0;
  const broker = row[8] || "Unknown";

  if (date && action) {
    transactions.push({
      date: date,
      action: action,
      amount: amount,
      type: type,
      symbol: symbol,
      broker: broker
    });
  }

  if (!holdings[type]) return;

  const holdingKey = `${symbol}__${broker}`;

  if (!holdings[type][holdingKey]) {
    holdings[type][holdingKey] = {
      symbol: symbol,
      broker: broker,
      name: name,
      units: 0,
      invested: 0
    };
  }

  const h = holdings[type][holdingKey];

  if (action === "BUY") {

    h.units += units;
    h.invested += amount;

    // --- NEW: Cash Withdrawn tracking ---
    // A BUY is treated as reinvestment: it drains the sellPool first.
    // If the BUY amount exceeds the current sellPool, the pool empties (floors at 0).
    sellPool -= amount;
    if (sellPool < 0) sellPool = 0;

  } else if (action === "SELL") {

    if (h.units > 0) {

      const ratio = units / h.units;

      // --- NEW: Realized Profit/Loss (Average Cost Method) ---
      // Average cost basis of the units being sold = h.invested * ratio
      // (this is exactly the amount the existing logic below subtracts from h.invested,
      // so we capture it here before mutating h.invested/h.units).
      const costOfUnitsSold = h.invested * ratio;
      const saleAmount = amount;
      const realizedPL = saleAmount - costOfUnitsSold;

      if (realizedPL > 0) {
        realizedProfit += realizedPL;
      } else if (realizedPL < 0) {
        realizedLoss += Math.abs(realizedPL);
      }

      // --- NEW: Cash Withdrawn tracking ---
      // Every SELL adds to the sellPool (proceeds available to withdraw or reinvest).
      sellPool += saleAmount;

      h.invested -= h.invested * ratio;
      h.units -= units;

      if (h.units < 0) h.units = 0;
      if (h.invested < 0) h.invested = 0;
    }
  }
});

  // 2. Map Stock and ETF Data from stockLive
  // 2. Map Stock and ETF Data from stockLive

const liveData = liveSheet.getDataRange().getValues();

const headers = liveData[0];
const colMap = {};

headers.forEach((header, index) => {
  colMap[String(header).toLowerCase()] = index;
});

for (let i = 1; i < liveData.length; i++) {

  const row = liveData[i];
  const symbol = row[colMap['symbol']];

  ['Stock', 'ETF'].forEach(assetType => {

    Object.keys(holdings[assetType]).forEach(key => {

      const h = holdings[assetType][key];

      if (h.symbol !== symbol) return;

      h.livePrice = parseFloat(row[colMap['price']]) || 0;
      h.marketCap = row[colMap['marketcap']] || 0;
      h.pe = parseFloat(row[colMap['pe']]) || 0;
      h.changePct = parseFloat(row[colMap['changepct']]) || 0;
      h.high52 = parseFloat(row[colMap['high52']]) || 0;
      h.low52 = parseFloat(row[colMap['low52']]) || 0;

      h.currentValue = h.livePrice * h.units;
      h.pnl = h.currentValue - h.invested;

      h.pnlPct =
        h.invested > 0
          ? (h.pnl / h.invested) * 100
          : 0;

      h.dayPnl =
        h.currentValue *
        h.changePct /
        (100 + h.changePct);

    });

  });
}

  // 3. Process Mutual Funds
  // 3. Process Mutual Funds

Object.keys(holdings.MF).forEach(key => {

  const m = holdings.MF[key];

  try {

    const schemeCode = m.symbol;

    const res = UrlFetchApp.fetch(
      `https://api.mfapi.in/mf/${schemeCode}/latest`
    );

    const json = JSON.parse(
      res.getContentText()
    );

    m.livePrice =
      parseFloat(json.data[0].nav) || 0;

    m.currentValue =
      m.livePrice * m.units;

    m.pnl =
      m.currentValue - m.invested;

    m.pnlPct =
      m.invested > 0
        ? (m.pnl / m.invested) * 100
        : 0;

    m.dayPnl = 0;

  } catch (e) {

    m.livePrice = 0;
    m.currentValue = 0;
    m.pnl = 0;
    m.pnlPct = 0;
    m.dayPnl = 0;

  }

});

  
  let invested=0,currentValue=0;
  ["Stock","ETF","MF"].forEach(type=>{
    Object.values(holdings[type]).forEach(h=>{
      invested+=h.invested||0;
      currentValue+=h.currentValue||0;
    });
  });

  const cashflows=[];
  transactions.forEach(txn=>{
    cashflows.push({
      date:new Date(txn.date),
      amount:txn.action==="BUY"?-txn.amount:txn.amount
    });
  });
  cashflows.push({date:new Date(),amount:currentValue});

  const portfolioXirr=calculateXIRR(cashflows);

const watchlist = getWatchlist(watchlistSheet);
  const notes = othersSheet ? othersSheet.getRange("A2").getValue() : "";

  // --- NEW: Derived portfolio analytics (reuses invested/currentValue computed above) ---
  const unrealizedPL = currentValue - invested;
  const unrealizedPLPct = invested > 0 ? (unrealizedPL / invested) * 100 : 0;
  const netRealizedPL = realizedProfit - realizedLoss;
  const wealthCreated = netRealizedPL + unrealizedPL;
  const cashWithdrawn = sellPool;

  // Final combined response
  const finalOutput = {
    version: VERSION,
    Portfolio:{
      // --- Existing fields (unchanged, preserved for backward compatibility) ---
      invested:invested,
      currentValue:currentValue,
      pnl:currentValue-invested,
      pnlPct: invested>0?((currentValue-invested)/invested)*100:0,
      xirr: portfolioXirr*100,

      // --- NEW analytics fields (appended, existing fields above are untouched) ---
      investedCapital: invested,
      unrealizedPL: unrealizedPL,
      unrealizedPLPct: unrealizedPLPct,
      realizedProfit: realizedProfit,
      realizedLoss: realizedLoss,
      netRealizedPL: netRealizedPL,
      wealthCreated: wealthCreated,
      cashWithdrawn: cashWithdrawn
    },
    Stock: holdings.Stock,
    ETF: holdings.ETF,
    MF: holdings.MF,
    Transactions: transactions,
    Watchlist: watchlist,
    Notes: notes
  };

  return ContentService.createTextOutput(JSON.stringify(finalOutput))
    .setMimeType(ContentService.MimeType.JSON);
}

function getWatchlist(sheet) {
  if (!sheet) {
    return {};
  }
  const data = sheet.getDataRange().getValues();
  if (data.length < 2) {
    return {};
  }
  const headers = data.shift();
  const colMap = {};
  headers.forEach((header, index) => colMap[header.toLowerCase()] = index);

  if (typeof colMap['symbol'] === 'undefined') {
      // return array of objects
      return data.map(row => {
          const rowData = {};
          headers.forEach((h, i) => rowData[h.toLowerCase()] = row[i]);
          return rowData;
      });
  }

  const watchlist = {};
  data.forEach(row => {
    const symbol = row[colMap['symbol']];
    if (symbol) {
      const item = {};
      for (const header in colMap) {
        item[header] = row[colMap[header]];
      }
      watchlist[symbol] = item;
    }
  });
  return watchlist;
}
