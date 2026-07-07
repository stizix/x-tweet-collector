// XRay content script — silent tweet scraper + follower scanner

const SEEN = new Set();

// ── Parsers ─────────────────────────────────────────────────────────────────

function parseCompact(str) {
  str = str.replace(/,/g, '').trim();
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  const m = str.match(/^([\d.]+)([KMB])$/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[m[2].toUpperCase()];
  return Math.round(n * mult);
}

function parseAriaCount(el) {
  if (!el) return 0;
  // aria-label is most reliable: "6 Replies. Reply"
  const label = el.getAttribute('aria-label') || '';
  const m = label.match(/^([\d,]+)/);
  if (m) return parseInt(m[1].replace(/,/g, ''), 10);
  // Fallback: look for a span containing only a compact number
  for (const span of el.querySelectorAll('span')) {
    if (span.childElementCount > 0) continue;
    const t = span.textContent.trim();
    if (t && /^[\d,.]+[KMB]?$/i.test(t)) return parseCompact(t);
  }
  return 0;
}

// ── DOM extractors ───────────────────────────────────────────────────────────

function getTweetId(article) {
  for (const a of article.querySelectorAll('a[href*="/status/"]')) {
    const m = (a.getAttribute('href') || '').match(/\/status\/(\d+)/);
    if (m) return m[1];
  }
  return null;
}

function getHandle(article) {
  const block = article.querySelector('[data-testid="User-Name"]');
  if (!block) return null;
  // Prefer the span that literally starts with @
  for (const span of block.querySelectorAll('span')) {
    if (span.childElementCount === 0 && span.textContent.trim().startsWith('@')) {
      return span.textContent.trim();
    }
  }
  // Fallback: derive from the first profile link href (/username)
  const link = block.querySelector('a[href^="/"]');
  if (link) {
    const seg = link.getAttribute('href').split('/')[1];
    if (seg) return '@' + seg;
  }
  return null;
}

function getText(article) {
  const el = article.querySelector('[data-testid="tweetText"]');
  return el ? el.innerText.trim() : '';
}

function getTimestamp(article) {
  const t = article.querySelector('time');
  return t ? t.getAttribute('datetime') : null;
}

function hasMedia(article) {
  return !!(
    article.querySelector('[data-testid="tweetPhoto"]') ||
    article.querySelector('[data-testid="videoPlayer"]') ||
    article.querySelector('[data-testid="videoComponent"]') ||
    article.querySelector('[data-testid="gif"]')
  );
}

function isQuoteTweet(article) {
  return !!(article.querySelector('[role="blockquote"]'));
}

function parseGroupLabel(label, keyword) {
  // Format: "6 replies, 7 likes, 110 views"
  const m = label.match(new RegExp('(\\d[\\d,]*)\\s+' + keyword, 'i'));
  return m ? parseInt(m[1].replace(/,/g, ''), 10) : 0;
}

function getEngagement(article) {
  // Primary: the [role="group"] wrapper has a combined aria-label with all counts.
  // Retweets are omitted from the group label when count is 0, so always read
  // [data-testid="retweet"] separately.
  const group = article.querySelector('[role="group"][aria-label]');
  const groupLabel = group ? group.getAttribute('aria-label') : '';

  return {
    reply_count:   groupLabel
      ? parseGroupLabel(groupLabel, 'repl')
      : parseAriaCount(article.querySelector('[data-testid="reply"]')),
    retweet_count: parseAriaCount(article.querySelector('[data-testid="retweet"]')),
    like_count:    groupLabel
      ? parseGroupLabel(groupLabel, 'like')
      : parseAriaCount(article.querySelector('[data-testid="like"]')),
    view_count:    groupLabel
      ? parseGroupLabel(groupLabel, 'view')
      : parseAriaCount(article.querySelector('a[href$="/analytics"]')),
  };
}

// Collect up to 5 visible reply articles when viewing a thread page
function getTopReplies(mainTweetId) {
  const m = window.location.pathname.match(/\/status\/(\d+)/);
  if (!m || m[1] !== mainTweetId) return [];
  const all = [...document.querySelectorAll('article[data-testid="tweet"]')];
  const idx = all.findIndex(a => getTweetId(a) === mainTweetId);
  if (idx < 0) return [];
  return all.slice(idx + 1, idx + 6).map(a => ({
    tweet_id:   getTweetId(a),
    handle:     getHandle(a),
    text:       getText(a),
    posted_at:  getTimestamp(a),
    ...getEngagement(a),
    has_media:  hasMedia(a),
    is_quote:   isQuoteTweet(a),
  })).filter(r => r.tweet_id);
}

// ── Main tweet scraper ────────────────────────────────────────────────────────

function parseTweet(article) {
  const tweet_id = getTweetId(article);
  if (!tweet_id) return null;
  return {
    tweet_id,
    handle:       getHandle(article),
    text:         getText(article),
    posted_at:    getTimestamp(article),
    collected_at: new Date().toISOString(),
    ...getEngagement(article),
    has_media:    hasMedia(article),
    is_quote:     isQuoteTweet(article),
    top_replies:  getTopReplies(tweet_id),
    replied:      false,
  };
}

// ── Port connection (keeps service worker alive) ──────────────────────────────

let port = null;
let onPortMessage = null; // set by the follower scanner while a scan runs

function getPort() {
  if (port) return port;
  port = chrome.runtime.connect({ name: 'xray' });
  port.onMessage.addListener(msg => { if (onPortMessage) onPortMessage(msg); });
  port.onDisconnect.addListener(() => {
    port = null;
    // Service worker was killed — reconnect after a short delay
    setTimeout(getPort, 1000);
  });
  return port;
}

function send(msg) {
  try {
    getPort().postMessage(msg);
  } catch (_) {
    // Port broke mid-send — reset and retry once
    port = null;
    try { getPort().postMessage(msg); } catch (__) {}
  }
}

getPort();

function scrapeArticle(article) {
  const id = getTweetId(article);
  if (!id) return;

  // On a thread page (/status/MAINID), only process the main tweet.
  // Reply articles must NOT be saved as standalone records — they're
  // embedded in top_replies[] of the main tweet instead.
  const threadMatch = window.location.pathname.match(/\/status\/(\d+)/);
  const mainId = threadMatch ? threadMatch[1] : null;
  if (mainId && id !== mainId) return;

  // Always re-scrape the thread main tweet so top_replies gets updated
  // as replies load in asynchronously after the initial render.
  const isThreadMain = mainId === id;
  if (SEEN.has(id) && !isThreadMain) return;

  const data = parseTweet(article);
  if (!data) return;
  SEEN.add(id);
  send({ type: 'SAVE_TWEET', data });
}

function scrapeTweets() {
  document.querySelectorAll('article[data-testid="tweet"]').forEach(scrapeArticle);
}

// ── Follower scanner — explicit button, auto-scroll, full diff ────────────────

function onFollowersPage() {
  return /\/[^/]+\/followers/.test(window.location.pathname);
}

function collectVisibleFollowers(into) {
  // Scope to the primary column — the "You might like" sidebar also uses
  // UserCell and would pollute the roster with people who don't follow you
  const col = document.querySelector('[data-testid="primaryColumn"]') || document;
  col.querySelectorAll('[data-testid="UserCell"]').forEach(cell => {
    const link = cell.querySelector('a[href^="/"]');
    if (!link) return;
    const seg = link.getAttribute('href').split('/')[1];
    if (seg) into.add('@' + seg);
  });
}

let scanning = false;

async function runScan(btn) {
  scanning = true;
  btn.disabled = true;

  const handles = new Set();
  let idleRounds = 0;
  let iterations = 0;

  // Start from the top so no one above the current position is missed
  window.scrollTo(0, 0);
  await new Promise(r => setTimeout(r, 600));

  // The list is virtualized: only cells near the viewport exist in the DOM.
  // Jumping straight to the bottom would skip everyone in between — scroll
  // by ~3/4 viewport steps and collect at every stop.
  while (idleRounds < 6 && iterations < 3000) {
    const before = handles.size;
    collectVisibleFollowers(handles);
    window.scrollBy(0, Math.round(window.innerHeight * 0.75));
    await new Promise(r => setTimeout(r, 400));
    collectVisibleFollowers(handles);

    const atBottom = window.scrollY + window.innerHeight
      >= document.documentElement.scrollHeight - 50;
    // Only count a round as idle once we've hit the bottom AND nothing new
    // appeared — scrollHeight keeps growing while X loads more pages
    idleRounds = (handles.size === before && atBottom) ? idleRounds + 1 : 0;
    iterations++;
    btn.textContent = `Scanning… ${handles.size}`;
  }

  window.scrollTo(0, 0);

  // Send the complete list in ONE message — immune to SW restarts mid-scan
  const result = await new Promise(resolve => {
    const timeout = setTimeout(() => resolve(null), 8000);
    onPortMessage = msg => {
      if (msg.type === 'SCAN_RESULT') {
        clearTimeout(timeout);
        onPortMessage = null;
        resolve(msg);
      }
    };
    send({ type: 'SCAN_FOLLOWERS', handles: [...handles] });
  });

  btn.textContent = result
    ? `✓ ${result.total} followers · +${result.added} · −${result.lost}`
    : `✓ ${handles.size} collected`;

  setTimeout(() => {
    btn.textContent = 'Scan followers';
    btn.disabled = false;
    scanning = false;
  }, 6000);
}

function ensureScanButton() {
  const existing = document.getElementById('xray-scan-btn');

  if (!onFollowersPage()) {
    if (existing && !scanning) existing.remove();
    return;
  }
  if (existing) return;

  const btn = document.createElement('button');
  btn.id = 'xray-scan-btn';
  btn.textContent = 'Scan followers';
  btn.style.cssText = [
    'position:fixed', 'bottom:24px', 'right:24px', 'z-index:99999',
    'padding:10px 18px', 'border:none', 'border-radius:24px',
    'background:#1d9bf0', 'color:#fff',
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
    'font-size:13px', 'font-weight:700', 'cursor:pointer',
    'box-shadow:0 4px 14px rgba(29,155,240,.45)',
  ].join(';');
  btn.addEventListener('click', () => { if (!scanning) runScan(btn); });
  document.body.appendChild(btn);
}

// ── Observers ────────────────────────────────────────────────────────────────

// MutationObserver — tweets debounced 400ms (need time to finish rendering),
// scan button checked on every mutation (SPA navigation adds/removes pages)
let debounce;
const observer = new MutationObserver(() => {
  ensureScanButton();
  clearTimeout(debounce);
  debounce = setTimeout(scrapeTweets, 400);
});
observer.observe(document.body, { childList: true, subtree: true });

// Initial pass
scrapeTweets();
ensureScanButton();

// Detect reply button clicks → label tweet as replied
document.addEventListener('click', e => {
  const btn = e.target.closest('[data-testid="reply"]');
  if (!btn) return;
  const article = btn.closest('article[data-testid="tweet"]');
  if (!article) return;
  const tweetId = getTweetId(article);
  if (tweetId) send({ type: 'MARK_REPLIED', tweetId });
}, true);
