/* =========================================================
   auth.js - accounts via Supabase Auth
   * Guest  : Supabase *anonymous* sign-in is opt-in from the login screen
             (+ a UUID in localStorage as a display id / offline fallback).
   * Email  : email/password login, account creation and password reset.
   * OAuth  : Google / Discord. A guest is UPGRADED with linkIdentity(),
             which keeps the same user id, so the guest's cloud save
             automatically belongs to the new account.
   * If Supabase is not configured the game simply runs local-only.
========================================================= */
const Auth = (() => {
    let client = null, user = null, initialized = false, initError = "";
    const listeners = [], readyWaiters = [];

    const cfg = () => window.MILO_CONFIG || {};
    const hasKeys = () =>
        !!(cfg().SUPABASE_URL && cfg().SUPABASE_ANON_KEY && !cfg().SUPABASE_URL.includes("YOUR_"));
    const configured = () => hasKeys() && !!client;

    /* Never let a slow network freeze the game: every cloud call gets a timeout. */
    const withTimeout = (promise, ms = 8000) =>
        Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

    /* The Supabase library (110 KB, self-hosted in /vendor) is only loaded AFTER the
       game is on screen, and only if keys are configured. */
    function loadLibrary() {
        if (window.supabase) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = "vendor/supabase-2.120.1.js"; s.async = true;
            s.onload = resolve; s.onerror = () => reject(new Error("could not load the Supabase library"));
            document.head.appendChild(s);
        });
    }

    function guestId() {
        let id = localStorage.getItem("miloGuestId");
        if (!id) {
            id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
            localStorage.setItem("miloGuestId", id);
        }
        return id;
    }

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

    const emit = () => listeners.forEach(fn => fn(profile(), user));

    /* Resolves once the session check is finished (or never blocks past `ms`). */
    function markReady() {
        initialized = true;
        readyWaiters.splice(0).forEach(fn => fn());
    }
    const whenReady = (ms = 3000) => new Promise(resolve => {
        if (initialized) return resolve();
        readyWaiters.push(resolve);
        setTimeout(resolve, ms);
    });
    const onChange = fn => listeners.push(fn);

    async function init() {
        guestId();
        if (!hasKeys()) { markReady(); emit(); return; }

        // A temporary session/network failure must not discard the client. If we
        // set client=null here, the game can never retry cloud auth until reload.
        try {
            await withTimeout(loadLibrary(), 10000);
            client = window.supabase.createClient(cfg().SUPABASE_URL, cfg().SUPABASE_ANON_KEY);
        } catch (e) {
            initError = e.message || "Could not initialize Supabase.";
            console.warn("Cloud accounts could not initialize:", initError);
            client = null;
        }

        if (client) {
            try {
                const { data, error } = await withTimeout(client.auth.getSession());
                if (error) throw error;
                user = data.session ? data.session.user : null;
                initError = "";
            } catch (e) {
                // Keep the client alive so a later login / retry can still work.
                initError = e.message || "Could not check the saved session.";
                user = null;
                console.warn("Could not restore cloud session; cloud login can be retried:", initError);
            }
            client.auth.onAuthStateChange((event, session) => {
                const newUser = session ? session.user : null;
                const changed = (newUser && newUser.id) !== (user && user.id) || event === "USER_UPDATED";
                user = newUser;
                if (changed) { emit(); if (user) SaveSystem.sync(); }
            });
        }
        markReady();
        emit();
        if (user) await SaveSystem.sync();
    }

    /* Anonymous auth is opt-in now: the first screen lets a player choose
       between signing in and playing as a guest. */
    async function continueAsGuest() {
        if (!client || cfg().ALLOW_GUEST_CLOUD === false) { emit(); return { }; }
        if (user && user.is_anonymous) { emit(); return { }; }
        try {
            const res = await withTimeout(client.auth.signInAnonymously());
            if (res.error) return { error: res.error.message };
            user = res.data.user;
            emit();
            await SaveSystem.sync();
            return { };
        } catch (e) {
            return { error: "Guest sign-in failed: " + e.message };
        }
    }

    async function prepareAccountSwitch() {
        if (user && user.is_anonymous && window.SaveSystem) await SaveSystem.pushNow();
    }

    async function signInWithPassword(email, password) {
        if (!client) return { error: "Cloud accounts are not configured. Continue as a guest or check config.js." };
        await prepareAccountSwitch();
        const { data, error } = await withTimeout(client.auth.signInWithPassword({ email, password }));
        if (error) return { error: error.message };
        user = data.user;
        emit();
        await SaveSystem.sync();
        return { };
    }

    async function signUpWithPassword(email, password) {
        if (!client) return { error: "Cloud accounts are not configured. Continue as a guest or check config.js." };
        await prepareAccountSwitch();
        const { data, error } = await withTimeout(client.auth.signUp({
            email,
            password,
            options: { emailRedirectTo: location.origin + location.pathname }
        }));
        if (error) return { error: error.message };
        if (!data.session) return { needsConfirmation: true };
        user = data.user;
        emit();
        await SaveSystem.sync();
        return { };
    }

    async function resetPassword(email) {
        if (!client) return { error: "Cloud accounts are not configured. Check config.js." };
        const { error } = await withTimeout(client.auth.resetPasswordForEmail(email, {
            redirectTo: location.origin + location.pathname
        }));
        return error ? { error: error.message } : { };
    }

    async function signInWithProvider(provider) {
        if (!client) return { error: "Cloud saves are not available (check config.js / connection)." };
        const options = { redirectTo: location.origin + location.pathname };
        if (user && user.is_anonymous) {
            await SaveSystem.pushNow();                               // make sure the guest save is uploaded first
            const { error } = await client.auth.linkIdentity({ provider, options });
            if (!error) return {};                                    // browser redirects to the provider
            console.warn("linkIdentity failed, falling back to normal sign-in:", error.message);
        }
        const { error } = await client.auth.signInWithOAuth({ provider, options });
        return error ? { error: error.message } : {};
    }

    async function signOut() {
        if (!client) return;
        await SaveSystem.pushNow();
        await client.auth.signOut();
        applySave(cloneDefault());                  // don't leak this account's save to the next guest
        const res = await client.auth.signInAnonymously();
        user = res.error ? null : res.data.user;
        emit();
    }

    return {
        init, onChange, profile, whenReady, signInWithProvider, signInWithPassword,
        signUpWithPassword, resetPassword, continueAsGuest, signOut,
        get client() { return client; },
        get user() { return user; },
        get initialized() { return initialized; },
        get initError() { return initError; },
        configured
    };
})();
window.Auth = Auth;
