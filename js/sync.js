/* RMSC Invoicing – cloud sync through Firebase (Auth + Firestore).
   The app keeps working from the copy on this device. When signed in, every change is copied to
   Firestore and changes made on other devices are pulled in. Works offline: changes queue up and
   go when there's signal again.

   Cloud layout: users/{uid}/records/{key}
     key = "docs__<id>" | "customers__<id>" | "priceList__<id>" | "settings__main"
     fields: col, id, json (the record as JSON text), updatedAt, device */
const FB = window.RMSC_FIREBASE_SDK || 'https://www.gstatic.com/firebasejs/13.4.0/';
const cfg = window.RMSC_FIREBASE;
const COLS = ['docs', 'customers', 'priceList'];
const DEVICE_KEY = 'rmsc-device-id';
const deviceId = localStorage.getItem(DEVICE_KEY) || (() => { const d = Math.random().toString(36).slice(2, 10); localStorage.setItem(DEVICE_KEY, d); return d; })();

let status = cfg && cfg.apiKey ? 'starting' : 'off';
let user = null;
let lastError = '';

const publish = s => { if (s) status = s; window.dispatchEvent(new CustomEvent('rmsc-sync', { detail: api.state() })); };

const api = {
  state: () => ({ status, email: user ? user.email : '', error: lastError, configured: status !== 'off' }),
  changed: () => {},
  signIn: async () => { throw new Error('Sync is not set up'); },
  signOut: async () => {},
  resetPassword: async () => { throw new Error('Sync is not set up'); },
  syncNow: () => {}
};
window.RMSCSync = api;

if (status !== 'off') start().catch(err => { console.error('Sync failed to start', err); lastError = 'Couldn’t load sync – are you online?'; publish('error'); });
else publish();

async function start() {
  const [{ initializeApp }, A, F] = await Promise.all([
    import(FB + 'firebase-app.js'), import(FB + 'firebase-auth.js'), import(FB + 'firebase-firestore.js')
  ]);
  const app = initializeApp(cfg);
  const auth = A.getAuth(app);
  const fs = F.initializeFirestore(app, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }) });

  let unsub = null;
  let lastSynced = new Map();   // key -> json last seen in / sent to the cloud
  let ready = false;            // true once the first snapshot has been merged
  let pushTimer = null;
  let knownKey = '';

  const loadKnown = () => { try { return new Set(JSON.parse(localStorage.getItem(knownKey) || '[]')); } catch (e) { return new Set(); } };
  const saveKnown = s => { try { localStorage.setItem(knownKey, JSON.stringify([...s])); } catch (e) { /* ignore */ } };
  const recsRef = () => F.collection(fs, 'users', user.uid, 'records');

  function localRecords(db) {
    const m = new Map();
    COLS.forEach(col => (db[col] || []).forEach(r => { if (r && r.id) m.set(`${col}__${r.id}`, JSON.stringify(r)); }));
    m.set('settings__main', JSON.stringify({ settings: db.settings, settingsUpdatedAt: db.meta.settingsUpdatedAt || '' }));
    return m;
  }

  function onSnap(snap) {
    // On a new device the first snapshot can come from an empty local cache. Wait for the real
    // server copy before merging, otherwise this device's blank settings could overwrite the cloud's.
    if (!ready && snap.metadata.fromCache && navigator.onLine) { publish('connecting'); return; }
    const db = window.RMSC.db;
    const local = localRecords(db);
    const known = loadKnown();
    const remote = new Map();
    const incoming = [];
    snap.docs.forEach(d => {
      const v = d.data();
      if (typeof v.json !== 'string') return;
      remote.set(d.id, v.json);
      if (d.metadata.hasPendingWrites) return;                 // our own write on its way up
      if (lastSynced.get(d.id) === v.json) return;            // nothing new
      if (local.get(d.id) !== v.json) incoming.push([d.id, v]);
      lastSynced.set(d.id, v.json);
    });
    // Records this device had seen in the cloud before, but which are gone now = deleted on another device.
    const gone = [...local.keys()].filter(k => k !== 'settings__main' && !remote.has(k) && known.has(k));
    saveKnown(new Set(remote.keys()));

    if (incoming.length || gone.length) {
      window.RMSC.applyRemote(db => {
        incoming.forEach(([key, v]) => {
          let rec; try { rec = JSON.parse(v.json); } catch (e) { return; }
          if (key === 'settings__main') {
            if (!ready && (db.meta.settingsUpdatedAt || '') > (rec.settingsUpdatedAt || '')) { lastSynced.delete(key); return; } // this device's settings are newer
            db.settings = { ...db.settings, ...rec.settings };
            db.meta.settingsUpdatedAt = rec.settingsUpdatedAt || '';
            return;
          }
          const col = v.col, list = db[col];
          if (!Array.isArray(list)) return;
          const i = list.findIndex(r => r.id === rec.id);
          if (i > -1) list[i] = rec; else list.push(rec);
        });
        gone.forEach(key => {
          const [col, id] = key.split('__');
          if (Array.isArray(db[col])) db[col] = db[col].filter(r => r.id !== id);
          lastSynced.delete(key);
        });
      });
    }
    if (!ready) { ready = true; }
    schedulePush(0);
    if (status !== 'syncing') publish(snap.metadata.fromCache ? 'offline' : 'synced');
  }

  async function push() {
    pushTimer = null;
    if (!user || !ready) return;
    const local = localRecords(window.RMSC.db);
    const ops = [];
    local.forEach((json, key) => { if (lastSynced.get(key) !== json) ops.push(['set', key, json]); });
    [...lastSynced.keys()].forEach(key => { if (!local.has(key)) ops.push(['del', key]); });
    if (!ops.length) return;
    publish('syncing');
    try {
      for (let i = 0; i < ops.length; i += 400) {
        const batch = F.writeBatch(fs);
        ops.slice(i, i + 400).forEach(([op, key, json]) => {
          const ref = F.doc(recsRef(), key);
          if (op === 'del') { batch.delete(ref); lastSynced.delete(key); return; }
          if (json.length > 900000) { console.warn('Record too big to sync', key); return; }
          const [col, id] = key.split('__');
          batch.set(ref, { col, id, json, updatedAt: F.serverTimestamp(), device: deviceId });
          lastSynced.set(key, json);
        });
        // Offline: the write is queued on the device and the promise only settles once it reaches the cloud.
        const p = batch.commit();
        if (!navigator.onLine) { p.catch(e => console.error(e)); continue; }
        await p;
      }
      lastError = '';
      publish(navigator.onLine ? 'synced' : 'offline');
    } catch (err) {
      console.error('Sync write failed', err);
      lastError = err.code === 'permission-denied' ? 'The cloud refused the change (permission denied).' : (err.message || 'Sync failed');
      lastSynced = new Map(); ready = false;   // re-merge on the next snapshot
      publish('error');
    }
  }

  function schedulePush(ms = 800) { clearTimeout(pushTimer); pushTimer = setTimeout(push, ms); }

  api.changed = () => { if (user) schedulePush(); };
  api.syncNow = () => schedulePush(0);
  api.signIn = async (email, password) => { lastError = ''; await A.signInWithEmailAndPassword(auth, email.trim(), password); };
  api.signOut = async () => { await A.signOut(auth); };
  api.resetPassword = async email => { await A.sendPasswordResetEmail(auth, email.trim()); };

  window.addEventListener('online', () => { if (user) { publish('syncing'); schedulePush(0); } });
  window.addEventListener('offline', () => { if (user) publish('offline'); });

  A.onAuthStateChanged(auth, u => {
    if (unsub) { unsub(); unsub = null; }
    clearTimeout(pushTimer);
    user = u; lastSynced = new Map(); ready = false;
    if (!u) { publish('signed-out'); return; }
    knownKey = 'rmsc-sync-known-' + u.uid;
    publish('connecting');
    unsub = F.onSnapshot(recsRef(), { includeMetadataChanges: true }, onSnap, err => {
      console.error('Sync listener failed', err);
      lastError = err.code === 'permission-denied' ? 'This account isn’t allowed to use the cloud copy.' : (err.message || 'Sync stopped');
      publish('error');
    });
  });
}
