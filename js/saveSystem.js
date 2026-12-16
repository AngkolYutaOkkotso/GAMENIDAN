/* =========================================================
   saveSystem.js - cloud sync on top of the local save
   The active save stays in miloMushroomSave; account snapshots are also kept
   separately so signing out or switching accounts cannot leak another save.
========================================================= */
const SaveSystem = (() => {
    const TABLE = "player_saves", KEY = "miloMushroomSave", GUEST = "guest", DEBOUNCE_MS = 2500;
    let timer = null, status = "local", syncing = null, activeOwner = null, carryFrom = null, lastError = "";
    const listeners = [], dirty = new Set(), revisions = new Map(), needsSync = new Set(), uploads = new Map();

    const setStatus = s => { if (s === status) return; status = s; listeners.forEach(fn => { try { fn(s); } catch (e) {} }); };
    const onStatus = fn => listeners.push(fn);
    const ownerOf = user => user && user.id ? user.id : GUEST;
    const live = () => typeof save === "undefined" ? null : save;
    const currentOwner = () => activeOwner || (live() && live().profile && live().profile.userId) || GUEST;
    const ready = () => !!(Auth.client && Auth.user && (activeOwner === null || activeOwner === Auth.user.id));
    const isCurrent = owner => ready() && Auth.user.id === owner && currentOwner() === owner;
    const snapshotKey = owner => owner === GUEST ? KEY + ":guest" : KEY + ":" + owner;
    const copy = data => JSON.parse(JSON.stringify(data));
    const normalized = data => typeof normalizeSave === "function" ? normalizeSave(data) : (data || {});
    const read = key => { try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; } catch (e) { return null; } };
    const write = (key, data) => { try { localStorage.setItem(key, JSON.stringify(data)); } catch (e) {} };
    const bump = owner => revisions.set(owner, (revisions.get(owner) || 0) + 1);

    function hasProgress(data) {
        if (!data || typeof data !== "object") return false;
        const g = data.gacha || {}, m = data.metro || {};
        return (typeof data.coins === "number" && data.coins !== 1000) ||
            (Array.isArray(data.unlockedHeroes) && data.unlockedHeroes.some(id => id !== "milo")) ||
            (data.completedLevels && Object.keys(data.completedLevels).length > 0) ||
            (g.totalPulls > 0 || (Array.isArray(g.history) && g.history.length > 0)) ||
            (m.bossDead || (Array.isArray(m.collected) && m.collected.length > 0) ||
             (Array.isArray(m.broken) && m.broken.length > 0) || (Array.isArray(m.visited) && m.visited.some(id => id !== "r0")) ||
             (m.abilities && Object.values(m.abilities).some(Boolean)));
    }

    function remember(owner = currentOwner()) {
        const data = live();
        if (data) write(snapshotKey(owner), data);
    }

    /* Called before Auth changes its public user. A guest can carry progress into
       a new account, but two regular accounts never share live local progress. */
    function activate(next, previous) {
        const data = live();
        if (!data) return;
        const oldOwner = currentOwner(), nextOwner = ownerOf(next);
        const oldGuest = oldOwner === GUEST || !!(previous && previous.is_anonymous);
        const first = activeOwner === null;
        if (oldOwner === nextOwner) {
            activeOwner = nextOwner;
            if (nextOwner !== GUEST && data.profile.userId !== nextOwner) {
                data.profile.userId = nextOwner;
                write(KEY, data);
            }
            if (nextOwner === GUEST) { setStatus("local"); carryFrom = null; }
            else if (first) { needsSync.add(nextOwner); setStatus("pending"); }
            remember(nextOwner);
            return;
        }

        remember(oldOwner);
        const stored = read(snapshotKey(nextOwner));
        let selected = stored;
        if (!selected && oldGuest && nextOwner !== GUEST) selected = data;
        if (previous && previous.is_anonymous && nextOwner === GUEST &&
            (!selected || (hasProgress(data) && (!hasProgress(selected) || (data.savedAt || 0) > (selected.savedAt || 0))))) selected = data;
        if (!selected) selected = typeof cloneDefault === "function" ? cloneDefault() : {};

        carryFrom = oldGuest && nextOwner !== GUEST && next && !next.is_anonymous && !stored && hasProgress(data) ? oldOwner : null;
        clearTimeout(timer); timer = null;
        activeOwner = nextOwner;
        lastError = "";
        if (nextOwner === GUEST) { setStatus("local"); carryFrom = null; }
        else { needsSync.add(nextOwner); setStatus("pending"); }

        const merged = normalized(selected);
        merged.profile = nextOwner === GUEST ? { name: "", avatar: "", method: "guest", userId: "" }
            : { ...(merged.profile || {}), userId: nextOwner };
        if (typeof applySave === "function") applySave(merged);
        else { Object.keys(data).forEach(k => delete data[k]); Object.assign(data, merged); write(KEY, data); }
        remember(nextOwner);
    }

    /* Plain JSON snapshot (numbers/strings/booleans/arrays/objects only). */
    function serialize(owner = currentOwner()) {
        const data = live();
        if (!data) return {};
        const p = Auth.profile();
        if (owner !== GUEST && Auth.user && Auth.user.id === owner) data.profile = { name: p.name, avatar: p.avatar, method: p.method, userId: owner };
        return copy(data);
    }

    function queue(owner) {
        if (!isCurrent(owner) || !dirty.has(owner)) return;
        clearTimeout(timer);
        timer = setTimeout(() => { timer = null; if (isCurrent(owner)) pushNow(); }, DEBOUNCE_MS);
    }
    function schedulePush() {
        const owner = currentOwner();
        remember(owner);
        if (!ready() || !Auth.user || owner !== Auth.user.id) return;
        dirty.add(owner); bump(owner); setStatus("pending"); queue(owner);
    }

    function pushNow() {
        clearTimeout(timer); timer = null;
        if (!ready()) return Promise.resolve();
        const owner = Auth.user.id;
        dirty.add(owner);
        if (syncing && syncing.owner === owner) return syncing.promise.then(() => {
            if (isCurrent(owner) && !needsSync.has(owner)) return upload(owner);
        });
        if (needsSync.has(owner)) return sync();
        return upload(owner);
    }

    function upload(owner) {
        if (!isCurrent(owner)) return Promise.resolve();
        const revision = revisions.get(owner) || 0;
        if (uploads.has(owner)) {
            const previous = uploads.get(owner);
            return previous.promise.then(() => {
                if (isCurrent(owner) && dirty.has(owner) && (revisions.get(owner) || 0) > previous.revision) return upload(owner);
            });
        }
        const data = serialize(owner);
        if (isCurrent(owner)) { setStatus("syncing"); lastError = ""; }
        const promise = (async () => {
            try {
                const { error } = await withTimeout(Auth.client.from(TABLE).upsert({ user_id: owner, data }));
                if (error) throw error;
                if ((revisions.get(owner) || 0) === revision) dirty.delete(owner);
                if (isCurrent(owner)) setStatus(dirty.has(owner) ? "pending" : "synced");
            } catch (e) {
                dirty.add(owner);
                if (isCurrent(owner)) { lastError = e?.message || String(e) || "Unknown cloud save error."; console.warn("Cloud save failed:", lastError); setStatus("error"); }
            }
        })().finally(() => { if (uploads.get(owner) && uploads.get(owner).promise === promise) uploads.delete(owner); });
        uploads.set(owner, { promise, revision });
        return promise;
    }

    function withTimeout(promise) {
        let timer;
        return Promise.race([Promise.resolve(promise), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 8000); })])
            .finally(() => clearTimeout(timer));
    }

    async function chooseCloud() {
        const message = "A cloud save exists for this account. OK = load the cloud save, Cancel = keep this device's progress and overwrite the cloud.";
        if (typeof window.confirmSaveConflict === "function") return window.confirmSaveConflict();
        if (typeof confirm === "function") return confirm(message);
        return false; // if no dialog is available, never discard local progress
    }

    function sync() {
        if (!ready()) { setStatus("local"); return Promise.resolve(); }
        const owner = Auth.user.id;
        if (syncing && syncing.owner === owner) return syncing.promise;
        const entry = { owner };
        entry.promise = doSync(owner).finally(() => {
            if (syncing === entry) syncing = null;
            if (isCurrent(owner) && dirty.has(owner) && !needsSync.has(owner)) queue(owner);
        });
        syncing = entry;
        return entry.promise;
    }

    async function doSync(owner) {
        if (!isCurrent(owner)) return;
        setStatus("syncing"); lastError = "";
        const revision = revisions.get(owner) || 0, source = carryFrom;
        let row, error;
        try {
            ({ data: row, error } = await withTimeout(Auth.client.from(TABLE).select("data").eq("user_id", owner).maybeSingle()));
        } catch (e) { error = e; }
        if (!isCurrent(owner)) return;
        if (error) {
            needsSync.add(owner); lastError = error?.message || String(error) || "Unknown cloud load error.";
            console.warn("Cloud load failed:", lastError); setStatus("error"); return;
        }
        needsSync.delete(owner);
        if (!row) { carryFrom = null; await upload(owner); return; }

        const cloud = normalized(row.data || {}), local = live();
        const localProgress = hasProgress(local), cloudProgress = hasProgress(cloud);
        const edited = (revisions.get(owner) || 0) !== revision;
        if (edited && localProgress) { carryFrom = null; await upload(owner); return; }
        if (source && localProgress && cloudProgress) {
            const useCloud = await chooseCloud();
            if (!isCurrent(owner)) return;
            carryFrom = null;
            if (!useCloud) { await upload(owner); return; }
        } else if (cloudProgress && !localProgress) {
            // A new/empty local save must not overwrite real progress in the cloud.
        } else if (localProgress && !cloudProgress) {
            carryFrom = null; await upload(owner); return;
        } else if ((cloud.savedAt || 0) < (local.savedAt || 0)) {
            carryFrom = null; await upload(owner); return;
        } else if ((cloud.savedAt || 0) === (local.savedAt || 0) && dirty.has(owner)) {
            carryFrom = null; await upload(owner); return;
        }
        carryFrom = null;
        cloud.profile = { ...(cloud.profile || {}), userId: owner };
        if (typeof applySave === "function") applySave(cloud);
        else { Object.keys(local).forEach(k => delete local[k]); Object.assign(local, cloud); write(KEY, local); }
        remember(owner); dirty.delete(owner); setStatus("synced");
    }

    document.addEventListener("visibilitychange", () => { if (document.hidden && ready() && dirty.has(Auth.user.id)) pushNow(); });
    window.addEventListener("pagehide", () => { if (ready() && dirty.has(Auth.user.id)) pushNow(); });

    return {
        schedulePush, pushNow, sync, serialize, remember, activate, onStatus,
        get status() { return status; }, get error() { return lastError; }
    };
})();
window.SaveSystem = SaveSystem;
