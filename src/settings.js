'use strict';
// Every wait the bot uses, editable on the Settings page.
// A number is not limited to a range: the page accepts any whole number, and the bot
// applies its own safety floor (100 ms) when it schedules the next try.
const GROUPS = [
  { name: 'Shows', help: "Which city's rush performances are loaded." },
  { name: 'Timing', help: 'Waits in milliseconds. Lower tries faster and asks more often; higher is gentler. No try is scheduled sooner than 100 ms.' },
  { name: 'Limits', help: 'When a performance should be left alone.' },
  { name: 'Checkout', help: 'What happens the moment a hold lands.' },
  { name: 'Login', help: 'Adding accounts on the Rush accounts and Lottery accounts tabs.' },
  { name: 'Lottery', help: 'Entering a lottery with many accounts: the requests are spread out, not sent all at once.' },
  { name: 'Gift cards', help: 'The Gift cards tab: opening Chrome signed in to make a basket.' },
];

const FIELDS = [
  { key: 'city', type: 'choice', def: '1', group: 'Shows', label: 'City', help: 'Only this city is loaded on the Shows page.',
    options: [{ value: '1', name: 'New York', currency: '$' }, { value: '2', name: 'London', currency: '£' }, { value: '3', name: 'Chicago', currency: '$' }] },
  { key: 'leadSeconds', type: 'number', def: 120, unit: 's', group: 'Timing', label: 'Start early', help: 'How long before the listed opening time to start trying. Windows often open a little early.' },
  { key: 'retryEarlyMs', type: 'number', def: 1000, unit: 'ms', group: 'Timing', label: 'Retry before opening', help: 'Wait between tries while the window has not opened yet.' },
  { key: 'retryOpenMs', type: 'number', def: 1000, unit: 'ms', group: 'Timing', label: 'Retry after a failure', help: 'Wait between tries once the window is open.' },
  { key: 'retryBusyMs', type: 'number', def: 1000, unit: 'ms', group: 'Timing', label: 'Retry when seats are in other carts', help: 'This is not a refusal, so it does not count as a failure. Retries only while tickets are listed as left; at 0 it just keeps reading the count.' },
  { key: 'errorBackoffMs', type: 'number', def: 5000, unit: 'ms', group: 'Timing', label: 'Wait after a connection error', help: 'Used when TodayTix cannot be reached or answers with a server error.' },
  { key: 'rateLimitMs', type: 'number', def: 30000, unit: 'ms', group: 'Timing', label: 'Wait when told to slow down', help: 'Used when TodayTix answers "too many requests".' },
  { key: 'idleMs', type: 'number', def: 10000, unit: 'ms', group: 'Timing', label: 'Idle check', help: 'How often to look again when nothing is about to open. It still wakes in time for the next window.' },
  { key: 'windowRefreshMs', type: 'number', def: 900, unit: 'ms', group: 'Timing', label: 'Refresh seat counts', help: 'How old the showtime list may get while trying. Larger means fewer requests.' },
  { key: 'afterHoldMs', type: 'number', def: 0, unit: 'ms', group: 'Timing', label: 'Pause after a hold ends', help: 'Extra rest after a hold expires or you finish it, before the next one.' },
  { key: 'requestTimeoutMs', type: 'number', def: 15000, unit: 'ms', group: 'Timing', label: 'Request timeout', help: 'Give up on a single request after this long.' },
  { key: 'maxFails', type: 'number', def: 5, unit: '', group: 'Limits', label: 'Failures before giving up', help: 'Real refusals on one performance before the bot leaves it alone.' },
  { key: 'cartMultiplier', type: 'number', def: 1, unit: '×', group: 'Limits', label: 'Requests per needed cart', help: 'Ask for more carts than you need, at the same time, each on its own account. If a time needs 1 cart and this is 2, two accounts ask at once. Needs a cart limit for that time to know how many are needed (otherwise 1 is needed). Extra carts that land can be finished. 0 counts as 1.' },
  { key: 'autoUnlock', type: 'toggle', def: true, group: 'Limits', label: 'Unlock rush automatically', help: 'If a first hold is refused, ask TodayTix to unlock rush for that show and try again.' },
  { key: 'openCheckout', type: 'toggle', def: true, group: 'Checkout', label: 'Open checkout automatically', help: 'Open Chrome on the checkout page as soon as a hold lands.' },
  { key: 'sound', type: 'toggle', def: true, group: 'Checkout', label: 'Play a sound on a hold', help: 'A short beep in this window.' },
  { key: 'loginAtOnce', type: 'number', def: 4, unit: '', group: 'Login', label: 'Logins at the same time', help: 'How many e-mails are logged in at once when you use an AYCD Inbox key. Higher is faster but asks TodayTix and AYCD more at once. 0 counts as 1.' },
  { key: 'ordersAtOnce', type: 'number', def: 30, unit: '', group: 'Login', label: 'Accounts checked at the same time (My shows)', help: 'How many accounts the My shows tab reads at once, each through its own proxy. Higher is faster. 0 counts as 1.' },
  { key: 'lotteryGapMinMs', type: 'number', def: 1000, unit: 'ms', group: 'Lottery', label: 'Shortest wait between accounts entering', help: 'Each account enters after a random wait between the shortest and longest value below. 0 = no wait.' },
  { key: 'lotteryGapMaxMs', type: 'number', def: 4000, unit: 'ms', group: 'Lottery', label: 'Longest wait between accounts entering', help: 'With 100 accounts and the defaults, entering takes about 4 minutes. The accounts go one after another, never at the same moment.' },
  { key: 'giftRandomProxy', type: 'toggle', def: true, group: 'Gift cards', label: 'Open signed-in browsers with a random proxy', help: 'The Open TodayTix in Chrome button and the Login page button on Accounts pick one of your saved proxies at random. Off = no proxy.' },
  { key: 'chromePath', type: 'text', def: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', group: 'Checkout', label: 'Chrome program', help: 'Full path to chrome.exe. Corrected by itself when wrong, and Chrome is installed if missing. Used by checkout and the Login page button.' },
];
const DEFAULTS = Object.fromEntries(FIELDS.map((f) => [f.key, f.def]));

function clean(input = {}) {
  const out = {};
  for (const f of FIELDS) {
    const v = input[f.key];
    if (f.type === 'number') {
      const n = v === '' || v === null || v === undefined ? NaN : Number(v);
      // Whole numbers only. Zero and very large values are allowed; a negative wait is nonsense, so it becomes 0.
      out[f.key] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : f.def;
    } else if (f.type === 'toggle') out[f.key] = typeof v === 'boolean' ? v : f.def;
    else if (f.type === 'choice') out[f.key] = f.options.some((o) => o.value === String(v)) ? String(v) : f.def;
    else out[f.key] = typeof v === 'string' ? v.trim() : f.def;
  }
  return out;
}
module.exports = { FIELDS, GROUPS, DEFAULTS, clean };
