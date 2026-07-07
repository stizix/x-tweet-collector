// XRay service worker — IndexedDB + port connection (keep-alive)

const DB_NAME = 'tweet_collector';
const DB_VERSION = 2;
const STORE = 'tweets';
const FOLLOWER_STORE = 'follower_store';

let dbPromise = null;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = e => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains(STORE)) {
          const s = d.createObjectStore(STORE, { keyPath: 'tweet_id' });
          s.createIndex('handle', 'handle');
          s.createIndex('collected_at', 'collected_at');
        }
        if (!d.objectStoreNames.contains(FOLLOWER_STORE)) {
          d.createObjectStore(FOLLOWER_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = e => resolve(e.target.result);
      req.onerror = e => { dbPromise = null; reject(e.target.error); };
    });
  }
  return dbPromise;
}

// ── Tweets ───────────────────────────────────────────────────────────────────

async function saveTweet(data) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const get = store.get(data.tweet_id);
    get.onsuccess = () => {
      const existing = get.result;
      store.put(existing
        ? { ...existing, ...data, replied: existing.replied || data.replied }
        : data
      );
    };
    tx.oncomplete = () => resolve();
    tx.onerror = e => reject(e.target.error);
  });
}

async function markReplied(tweetId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const get = store.get(tweetId);
    get.onsuccess = () => {
      const rec = get.result;
      if (rec) { rec.replied = true; store.put(rec); }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = e => reject(e.target.error);
  });
}

async function getAllTweets() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = e => reject(e.target.error);
  });
}

async function countTweets() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = e => reject(e.target.error);
  });
}

// ── Follower roster ───────────────────────────────────────────────────────────
// One persistent document: { id: 'roster', followers: { '@handle': record },
// last_scan, active_count }. Followers are never deleted — people who
// disappear are marked status:'lost' with a timestamp; refollows reactivate.

async function updateRoster(handles) {
  const db = await openDB();
  const now = new Date().toISOString();
  const scanned = new Set(handles);

  return new Promise((resolve, reject) => {
    const tx = db.transaction(FOLLOWER_STORE, 'readwrite');
    const store = tx.objectStore(FOLLOWER_STORE);
    let summary = null;

    const get = store.get('roster');
    get.onsuccess = () => {
      const roster = (get.result && get.result.followers) || {};
      let added = 0, lost = 0;

      for (const h of scanned) {
        if (!roster[h]) {
          roster[h] = { first_seen: now, status: 'active' };
          added++;
        } else if (roster[h].status === 'lost') {
          // Refollowed — reactivate
          roster[h].status = 'active';
          delete roster[h].lost_at;
          added++;
        }
      }

      for (const [h, rec] of Object.entries(roster)) {
        if (rec.status === 'active' && !scanned.has(h)) {
          rec.status = 'lost';
          rec.lost_at = now;
          lost++;
        }
      }

      summary = { total: scanned.size, added, lost };
      store.put({ id: 'roster', followers: roster, last_scan: now, active_count: scanned.size });
    };

    tx.oncomplete = () => resolve(summary);
    tx.onerror = e => reject(e.target.error);
  });
}

async function getRoster() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FOLLOWER_STORE, 'readonly');
    const req = tx.objectStore(FOLLOWER_STORE).get('roster');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = e => reject(e.target.error);
  });
}

// ── Port connections (keep service worker alive) ─────────────────────────────

chrome.runtime.onConnect.addListener(port => {
  port.onMessage.addListener(async msg => {
    if (msg.type === 'SAVE_TWEET') {
      try { await saveTweet(msg.data); }
      catch (e) { console.error('[xray] saveTweet', e); }
    }
    if (msg.type === 'MARK_REPLIED') {
      try { await markReplied(msg.tweetId); }
      catch (e) { console.error('[xray] markReplied', e); }
    }
    if (msg.type === 'SCAN_FOLLOWERS') {
      try {
        const summary = await updateRoster(msg.handles);
        port.postMessage({ type: 'SCAN_RESULT', ...summary });
      } catch (e) {
        console.error('[xray] updateRoster', e);
        port.postMessage({ type: 'SCAN_RESULT', total: msg.handles.length, added: 0, lost: 0 });
      }
    }
  });
});

// ── One-shot messages for popup ───────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg.type === 'EXPORT') {
    getAllTweets()
      .then(data => respond({ ok: true, data }))
      .catch(e => respond({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'COUNT') {
    countTweets()
      .then(count => respond({ ok: true, count }))
      .catch(e => respond({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'RESET_FOLLOWERS') {
    openDB().then(db => {
      const tx = db.transaction(FOLLOWER_STORE, 'readwrite');
      tx.objectStore(FOLLOWER_STORE).clear();
      tx.oncomplete = () => respond({ ok: true });
      tx.onerror = e => respond({ ok: false, error: e.target.error.message });
    }).catch(e => respond({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'GET_UNFOLLOWERS') {
    getRoster()
      .then(roster => {
        if (!roster) { respond({ ok: true, list: [], snapshot: null }); return; }
        const list = Object.entries(roster.followers)
          .filter(([, rec]) => rec.status === 'lost')
          .map(([handle, rec]) => ({ handle, detected_at: rec.lost_at }))
          .sort((a, b) => a.detected_at.localeCompare(b.detected_at));
        respond({
          ok: true,
          list,
          snapshot: { count: roster.active_count, date: roster.last_scan },
        });
      })
      .catch(e => respond({ ok: false, error: e.message }));
    return true;
  }
});
