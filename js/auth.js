/* =========================================================
   auth.js - accounts via Supabase Auth
   * Guest  : anonymous cloud sign-in when enabled; local play always works.
   * Email  : email/password login, account creation and password reset.
   * OAuth  : Google / Discord; guests can link an identity without losing progress.
========================================================= */
const Auth = (() => {
    let client = null, user = null, initialized = false, initError = "";
    let initPromise = null, guestAttempt = null, guestCloudError = "", guestCloudReason = "";
    let localGuestId = "", guestPreference = null, subscribed = false;
    const listeners = [], readyWaiters = [];

    const cfg = () => window.MILO_CONFIG || {};
    const hasKeys = () => !!(cfg().SUPABASE_URL && cfg().SUPABASE_ANON_KEY &&
        !cfg().SUPABASE_URL.includes("YOUR_") && !cfg().SUPABASE_ANON_KEY.includes("YOUR_"));
    const configured = () => hasKeys() && !!client;
    const cloudGuests = () => cfg().ALLOW_GUEST_CLOUD !== false && hasKeys();
    const storage = {
        get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
        set(key, value) { try { localStorage.setItem(key, value); } catch (e) {} }
    };

    /* A timeout must never outlive its request or prevent a guest from playing. */
    function withTimeout(promise, ms = 8000) {
        let timer;
        return Promise.race([
            Promise.resolve(promise),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })
        ]).finally(() => clearTimeout(timer));
    }
    const message = error => (error && (error.message || error.msg || error.error_description)) || String(error || "Unknown account error.");
    function accountError(error) {
        if (/timeout|failed to fetch|network|fetch failed/i.test(message(error))) return "Cloud accounts are unreachable. Check your connection and try again; you can still play as a guest.";
        return message(error);
    }

    /* The Supabase library is self-hosted and lazy-loaded; failed script tags are
       removed so a later retry can actually load it again. */
    let libraryPromise = null;
    function loadLibrary() {
        if (window.supabase && typeof window.supabase.createClient === "function") return Promise.resolve();
        if (libraryPromise) return libraryPromise;
        libraryPromise = new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = "vendor/supabase-2.120.1.js"; s.async = true;
            s.onload = () => window.supabase ? resolve() : reject(new Error("Could not load the Supabase library."));
            s.onerror = () => { s.remove(); reject(new Error("Could not load the Supabase library.")); };
            document.head.appendChild(s);
        }).finally(() => { libraryPromise = null; });
        return libraryPromise;
    }

    function guestId() {
        if (localGuestId) return localGuestId;
        localGuestId = storage.get("miloGuestId");
        if (!localGuestId) {
            localGuestId = (typeof crypto !== "undefined" && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2);
            storage.set("miloGuestId", localGuestId);
        }
        return localGuestId;
    }
    const guestChosen = () => guestPreference === null ? storage.get("miloGuestMode") === "true" : guestPreference;
    const rememberGuest = value => { guestPreference = value; storage.set("miloGuestMode", value ? "true" : "false"); };

    function profile() {
        if (!user) return { name: "Guest-" + guestId().slice(0, 4), avatar: "", method: "guest", cloud: false };
        const m = user.user_metadata || {};
        return {
            name: user.is_anonymous ? "Guest-" + user.id.slice(0, 4)
                                    : (m.full_name || m.name || m.user_name || user.email || "Player"),
            avatar: m.avatar_url || "",
            method: user.is_anonymous ? "guest" : ((user.app_metadata || {}).provider || "oauth"),
            cloud: true
        };
    }

    const emit = () => listeners.forEach(fn => { try { fn(profile(), user); } catch (e) { console.warn("Account listener failed:", e); } });
    function markReady() {
        initialized = true;
        readyWaiters.splice(0).forEach(fn => fn());
    }
    const whenReady = (ms = 3000) => new Promise(resolve => {
        if (initialized) return resolve();
        let timer;
        const done = () => { clearTimeout(timer); resolve(); };
        readyWaiters.push(done);
        timer = setTimeout(() => {
            const i = readyWaiters.indexOf(done); if (i >= 0) readyWaiters.splice(i, 1);
            done();
        }, ms);
    });
    const onChange = fn => listeners.push(fn);

    function activate(next, previous) {
        if (window.SaveSystem && SaveSystem.activate) SaveSystem.activate(next, previous);
    }
    function setUser(next, event = "", sync = true) {
        const previous = user;
        const changed = (next && next.id) !== (previous && previous.id);
        if (changed || (!initialized && !next)) activate(next, previous);
        user = next || null;
        if (changed || event === "USER_UPDATED") {
            if (user && !user.is_anonymous) rememberGuest(false);
            emit();
            // Supabase auth callbacks run under its session lock. Defer cloud work
            // so a database request cannot deadlock while waiting for getSession().
            if (sync && user) setTimeout(() => { if (user && window.SaveSystem) SaveSystem.sync().catch(() => {}); }, 0);
        }
        return changed;
    }

    function subscribe() {
        if (subscribed) return;
        subscribed = true;
        client.auth.onAuthStateChange((event, session) => {
            const next = session ? session.user : null;
            if (event === "INITIAL_SESSION" && initialized) return; // getSession already handled restoration
            if (event === "TOKEN_REFRESHED") { if (next) user = next; return; }
            if (event === "SIGNED_OUT" && !user) return;
            setUser(next, event);
        });
    }

    async function doInit() {
        guestId();
        if (!hasKeys()) { activate(null, null); markReady(); emit(); return; }
        try {
            await withTimeout(loadLibrary(), 8000);
            if (!client) client = window.supabase.createClient(cfg().SUPABASE_URL, cfg().SUPABASE_ANON_KEY);
        } catch (e) {
            initError = message(e); client = null;
            console.warn("Cloud accounts could not initialize:", initError);
        }
        if (client) {
            try {
                const { data, error } = await withTimeout(client.auth.getSession());
                if (error) throw error;
                const restored = data && data.session ? data.session.user : null;
                if (restored && restored.is_anonymous && cfg().ALLOW_GUEST_CLOUD === false) {
                    activate(null, restored);
                    try { await withTimeout(client.auth.signOut({ scope: "local" })); } catch (e) {}
                    user = null;
                } else setUser(restored);
                initError = "";
            } catch (e) {
                initError = message(e);
                console.warn("Could not restore cloud session; cloud login can be retried:", initError);
                if (!user) activate(null, null);
            }
            subscribe();
        } else activate(null, null);
        markReady();
        emit();
    }

    function init(retry = false) {
        if (retry && !client) { initPromise = null; initialized = false; subscribed = false; }
        if (!initPromise) initPromise = doInit().finally(markReady);
        return initPromise;
    }

    function localGuest(reason = "", error = "") {
        guestCloudReason = reason; guestCloudError = error;
        rememberGuest(true);
        activate(null, user);
        emit();
        return { local: true, ...(reason ? { warning: guestCloudError, reason } : {}) };
    }

    async function doGuest() {
        if (user && user.is_anonymous && cfg().ALLOW_GUEST_CLOUD === false) {
            activate(null, user); user = null;
            if (client) try { await withTimeout(client.auth.signOut({ scope: "local" })); } catch (e) {}
        }
        if (user && user.is_anonymous) { rememberGuest(true); guestCloudError = ""; guestCloudReason = ""; emit(); return { cloud: true }; }
        if (user) await signOut(false);
        if (!cloudGuests()) return localGuest();
        if (!client && !initialized) {
            if (!initPromise) init();
            await whenReady(1500);
        }
        if (!client) return localGuest("unavailable", "Cloud guest saves are unavailable. Progress will be saved on this device.");
        try {
            const res = await withTimeout(client.auth.signInAnonymously(), 4500);
            if (res.error) throw res.error;
            if (!res.data || !res.data.user) throw new Error("No guest account was returned.");
            guestCloudError = ""; guestCloudReason = "";
            rememberGuest(true);
            setUser(res.data.user);
            if (window.SaveSystem) SaveSystem.sync().catch(() => {});
            return { cloud: true };
        } catch (e) {
            const text = message(e);
            const disabled = /anonymous.*(disabled|not enabled|not allowed)|anonymous_provider_disabled/i.test((e && e.code) + " " + text);
            return localGuest(disabled ? "disabled" : "unavailable", disabled
                ? "Anonymous cloud sign-ins are disabled. You can still play; progress will be saved on this device."
                : "Cloud guest saves are unavailable. You can still play; progress will be saved on this device.");
        }
    }

    /* Guest is always playable, including when Supabase is offline or the project
       has anonymous sign-ins turned off. The warning is informational, not an error. */
    function continueAsGuest() {
        if (!guestAttempt) guestAttempt = doGuest().finally(() => { guestAttempt = null; });
        return guestAttempt;
    }
    async function retryGuestCloud() {
        if (!cloudGuests()) return { local: true };
        try {
            if (!client) await init(true);
            if (!client) return localGuest("unavailable", "Cloud guest saves are still unavailable. Progress is saved on this device.");
            guestCloudError = ""; guestCloudReason = "";
            return await continueAsGuest();
        } catch (e) { return localGuest("unavailable", "Cloud guest saves are still unavailable. Progress is saved on this device."); }
    }

    async function prepareAccountSwitch() {
        if (user && window.SaveSystem) await withTimeout(SaveSystem.pushNow(), 3500).catch(() => {});
    }
    const redirect = () => location.origin + location.pathname;

    async function signInWithPassword(email, password) {
        if (!client) return { error: "Cloud accounts are not configured. Continue as a guest or check config.js." };
        try {
            await prepareAccountSwitch();
            const { data, error } = await withTimeout(client.auth.signInWithPassword({ email, password }));
            if (error) return { error: accountError(error) };
            if (!data || !data.user) return { error: "No account was returned. Please try again." };
            rememberGuest(false); setUser(data.user);
            if (window.SaveSystem) await SaveSystem.sync();
            return {};
        } catch (e) { return { error: accountError(e) }; }
    }

    async function signUpWithPassword(email, password) {
        if (!client) return { error: "Cloud accounts are not configured. Continue as a guest or check config.js." };
        try {
            await prepareAccountSwitch();
            if (user && user.is_anonymous) {
                // Updating an anonymous identity converts it in place; signUp would
                // create a separate user and leave the guest's cloud save behind.
                const { data, error } = await withTimeout(client.auth.updateUser({ email, password }, { emailRedirectTo: redirect() }));
                if (error) return { error: accountError(error) };
                const updated = data && data.user;
                if (!updated) return { error: "No account was returned. Please try again." };
                if (updated.is_anonymous || !updated.email_confirmed_at) return { needsConfirmation: true };
                rememberGuest(false); setUser(updated);
                if (window.SaveSystem) await SaveSystem.sync();
                return {};
            }
            const { data, error } = await withTimeout(client.auth.signUp({ email, password, options: { emailRedirectTo: redirect() } }));
            if (error) return { error: accountError(error) };
            if (!data || !data.session) return { needsConfirmation: true };
            if (!data.user) return { error: "No account was returned. Please try again." };
            rememberGuest(false); setUser(data.user);
            if (window.SaveSystem) await SaveSystem.sync();
            return {};
        } catch (e) { return { error: accountError(e) }; }
    }

    async function resetPassword(email) {
        if (!client) return { error: "Cloud accounts are not configured. Check config.js." };
        try {
            const { error } = await withTimeout(client.auth.resetPasswordForEmail(email, { redirectTo: redirect() }));
            return error ? { error: accountError(error) } : {};
        } catch (e) { return { error: accountError(e) }; }
    }

    async function signInWithProvider(provider) {
        if (!client) return { error: "Cloud saves are not available (check config.js / connection)." };
        const options = { redirectTo: redirect() };
        try {
            if (user && user.is_anonymous) {
                await prepareAccountSwitch();
                const { error } = await withTimeout(client.auth.linkIdentity({ provider, options }));
                if (!error) return {};
                console.warn("Identity linking failed; trying regular sign-in:", message(error));
            }
            const { error } = await withTimeout(client.auth.signInWithOAuth({ provider, options }));
            return error ? { error: accountError(error) } : {};
        } catch (e) { return { error: accountError(e) }; }
    }

    async function signOut(clearGuest = true) {
        if (user && window.SaveSystem) await withTimeout(SaveSystem.pushNow(), 3500).catch(() => {});
        let error = null;
        if (client) {
            try { const res = await withTimeout(client.auth.signOut({ scope: "local" }), 4500); error = res && res.error; }
            catch (e) { error = e; }
        }
        if (clearGuest) rememberGuest(false);
        setUser(null);
        if (!user) activate(null, null);
        emit();
        return error ? { warning: "Signed out on this device; cloud sign-out could not be confirmed." } : {};
    }

    return {
        init, onChange, profile, whenReady, signInWithProvider, signInWithPassword,
        signUpWithPassword, resetPassword, continueAsGuest, retryGuestCloud, signOut, guestChosen,
        get client() { return client; }, get user() { return user; }, get initialized() { return initialized; },
        get initError() { return initError; }, get guestCloudError() { return guestCloudError; },
        get guestCloudReason() { return guestCloudReason; }, configured, cloudGuests
    };
})();
window.Auth = Auth;
