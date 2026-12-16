/* Run: node tests/accounts.test.js
   Auth and save tests with a mocked Supabase client; no network or credentials. */
const fs = require("fs"), vm = require("vm"), path = require("path");
let pass = 0, fail = 0;
const ok = (condition, name) => { condition ? pass++ : fail++; console.log((condition ? "PASS " : "FAIL ") + name); };
const tick = () => new Promise(resolve => setImmediate(resolve));
const clone = value => JSON.parse(JSON.stringify(value));
const defaults = () => ({ coins: 1000, selectedHero: "milo", unlockedHeroes: ["milo"], completedLevels: {}, settings: { music: true, sound: true }, savedAt: 0, profile: { name: "", avatar: "", method: "guest", userId: "" }, gacha: { totalPulls: 0, banners: {}, history: [] }, metro: null });
const progress = (coins = 1250) => ({ ...defaults(), coins, completedLevels: { "0-0": true }, savedAt: 100 });

function harness(options = {}) {
    const storage = Object.assign({}, options.storage || {}), events = [], writes = [], reads = [];
    const db = { rows: options.rows || {}, error: options.dbError || null };
    const auth = {
        calls: [], listener: null,
        getSession: async () => ({ data: { session: options.session || null }, error: options.sessionError || null }),
        onAuthStateChange(fn) { auth.listener = fn; return { data: { subscription: { unsubscribe() {} } } }; },
        signInAnonymously: async () => { auth.calls.push("anonymous"); if (options.anonymousError) return { data: null, error: options.anonymousError }; return { data: { user: options.anonymousUser || { id: "guest-cloud", is_anonymous: true } }, error: null }; },
        signInWithPassword: async () => { auth.calls.push("password"); return { data: { user: options.passwordUser || { id: "account", email: "a@example.com" } }, error: null }; },
        signUp: async () => { auth.calls.push("signup"); return { data: { user: { id: "new", email: "a@example.com" }, session: {} }, error: null }; },
        updateUser: async () => { auth.calls.push("update"); return { data: { user: options.updatedUser || { id: "guest-cloud", is_anonymous: true } }, error: null }; },
        signOut: async () => { auth.calls.push("signout"); if (auth.listener) auth.listener("SIGNED_OUT", null); return { error: null }; },
        resetPasswordForEmail: async () => ({ error: null }),
        linkIdentity: async () => ({ error: null }), signInWithOAuth: async () => ({ error: null })
    };
    const client = { auth, from(table) {
        return {
            select() { return { eq(key, owner) { return { maybeSingle() { reads.push(owner); if (options.read) return options.read(owner, db); return Promise.resolve({ data: db.rows[owner] || null, error: db.error }); } }; } }; },
            upsert(row) { writes.push(clone(row)); if (options.write) return options.write(row); db.rows[row.user_id] = { data: clone(row.data) }; return Promise.resolve({ error: null }); }
        };
    } };
    const context = {
        console: { warn() {}, error() {} }, setTimeout(fn, ms) { const timer = setTimeout(fn, ms); if (timer.unref) timer.unref(); return timer; }, clearTimeout, setImmediate,
        document: { addEventListener() {}, createElement() { return { remove() {} }; }, head: { appendChild() {} } },
        location: { origin: "https://example.test", pathname: "/" }, crypto: { randomUUID: () => "local-guest-id" },
        localStorage: { getItem: key => key in storage ? storage[key] : null, setItem: (key, value) => { storage[key] = String(value); }, removeItem: key => { delete storage[key]; } },
        addEventListener() {}, confirm: () => options.choice !== false,
        MILO_CONFIG: { SUPABASE_URL: "https://example.supabase.co", SUPABASE_ANON_KEY: "public-test-key", ALLOW_GUEST_CLOUD: options.allow !== false, PROVIDERS: ["google"] },
        supabase: { createClient() { if (options.clientError) throw options.clientError; return client; } },
        save: options.save || defaults(), cloneDefault: defaults,
        normalizeSave: data => ({ ...defaults(), ...(data || {}), profile: { ...defaults().profile, ...((data && data.profile) || {}) } }),
        applySave(data) { context.save = clone(data); storage.miloMushroomSave = JSON.stringify(context.save); }
    };
    context.window = context;
    vm.createContext(context);
    const load = file => vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, { filename: file });
    load("js/auth.js"); load("js/saveSystem.js");
    return { context, auth, client, storage, db, writes, reads, events, Auth: context.Auth, SaveSystem: context.SaveSystem };
}

(async () => {
    {
        const h = harness({ anonymousError: { code: "anonymous_provider_disabled", message: "Anonymous sign-ins are disabled" } });
        await h.Auth.init(); const result = await h.Auth.continueAsGuest();
        ok(result.local && !result.error && result.reason === "disabled", "disabled anonymous sign-ins fall back to local play without an error");
        ok(h.Auth.user === null && h.Auth.guestChosen() && h.storage.miloGuestMode === "true", "local guest choice is remembered and no failed user is installed");
        ok(h.SaveSystem.status === "local" && h.writes.length === 0, "local fallback never writes a cloud save");
    }
    {
        const h = harness({ allow: false }); await h.Auth.init(); const result = await h.Auth.continueAsGuest();
        ok(result.local && h.auth.calls.indexOf("anonymous") === -1, "ALLOW_GUEST_CLOUD=false skips anonymous requests entirely");
    }
    {
        const h = harness({ anonymousError: new Error("Failed to fetch") }); await h.Auth.init(); const result = await h.Auth.continueAsGuest();
        ok(result.local && result.warning && !result.error, "network failure still lets the guest play locally");
        h.auth.signInAnonymously = async () => ({ data: { user: { id: "guest-retry", is_anonymous: true } }, error: null });
        const retry = await h.Auth.retryGuestCloud();
        ok(retry.cloud && h.Auth.user.id === "guest-retry" && !h.Auth.guestCloudError, "guest cloud save can be retried without reloading");
    }
    {
        const h = harness({ allow: false, session: { user: { id: "old-guest", is_anonymous: true } } });
        await h.Auth.init(); const result = await h.Auth.continueAsGuest();
        ok(result.local && h.Auth.user === null && h.auth.calls.includes("signout"), "a previously anonymous session is cleared when guest cloud is explicitly disabled");
    }
    {
        const h = harness({ clientError: new Error("library unavailable") }); await h.Auth.init(); const result = await h.Auth.continueAsGuest();
        ok(result.local && h.Auth.initialized && h.Auth.initError, "a broken client cannot block guest play or leave startup pending");
    }
    {
        const h = harness(); await h.Auth.init(); const result = await h.Auth.continueAsGuest(); await tick();
        ok(result.cloud && h.Auth.user.id === "guest-cloud", "available anonymous cloud sign-in still works");
        ok(h.writes.some(w => w.user_id === "guest-cloud"), "anonymous guest progress is uploaded to its own row");
    }
    {
        const h = harness({ session: { user: { id: "account", email: "a@example.com" } } });
        await h.Auth.init(); await tick();
        await h.Auth.signOut();
        ok(h.auth.calls.filter(c => c === "anonymous").length === 0 && h.Auth.user === null, "sign-out never silently creates another anonymous account");
        ok(h.SaveSystem.status === "local", "sign-out returns cloud status to local");
    }
    {
        const h = harness({ session: { user: { id: "guest-cloud", is_anonymous: true } } });
        await h.Auth.init(); await h.Auth.signUpWithPassword("a@example.com", "password");
        ok(h.auth.calls.includes("update") && !h.auth.calls.includes("signup"), "guest email sign-up converts the existing anonymous identity");
    }
    {
        const guest = progress(1300), h = harness({ save: guest });
        await h.Auth.init(); h.SaveSystem.activate({ id: "A", email: "a@example.com" }, null);
        h.context.save.coins = 2000; h.SaveSystem.remember();
        h.SaveSystem.activate(null, { id: "A", email: "a@example.com" });
        ok(h.context.save.coins === 1300 && !h.context.save.profile.userId, "signing out restores the guest snapshot instead of leaking account progress");
        h.SaveSystem.activate({ id: "B", email: "b@example.com" }, null);
        ok(h.context.save.coins === 1300, "a different account can receive guest progress without receiving another account's save");
    }
    {
        const h = harness({ session: { user: { id: "A", email: "a@example.com" } }, save: progress(1400), rows: { A: { data: { ...progress(1700), savedAt: 200 } } } });
        h.context.save.profile.userId = "A"; await h.Auth.init(); await h.SaveSystem.sync();
        ok(h.context.save.coins === 1700 && h.SaveSystem.status === "synced", "same-account cloud sync loads a newer cloud save");
    }
    {
        const h = harness({ save: progress(1400), rows: { A: { data: { ...progress(1700), savedAt: 200 } } }, choice: true });
        await h.Auth.init(); h.auth.listener("SIGNED_IN", { user: { id: "A", email: "a@example.com" } }); await h.SaveSystem.sync();
        ok(h.context.save.coins === 1700 && h.writes.length === 0, "choosing cloud in a guest/account conflict loads it without overwriting it");
    }
    {
        const h = harness({ save: progress(1400), rows: { A: { data: { ...progress(1700), savedAt: 200 } } }, choice: false });
        await h.Auth.init(); h.SaveSystem.activate({ id: "A", email: "a@example.com" }, null);
        h.auth.listener("SIGNED_IN", { user: { id: "A", email: "a@example.com" } }); await h.SaveSystem.sync();
        ok(h.context.save.coins === 1400 && h.writes.some(w => w.user_id === "A" && w.data.coins === 1400), "choosing local in a guest/account conflict preserves and uploads device progress");
    }
    {
        const h = harness({ session: { user: { id: "A", email: "a@example.com" } }, save: progress(1400), dbError: { message: "offline" } });
        h.context.save.profile.userId = "A"; await h.Auth.init(); await h.SaveSystem.sync(); await h.SaveSystem.pushNow();
        ok(h.writes.length === 0 && h.context.save.coins === 1400 && h.SaveSystem.status === "error", "a failed cloud read never overwrites an unknown cloud save");
    }
    {
        let release; const pending = new Promise(resolve => { release = resolve; });
        const h = harness({ session: { user: { id: "A", email: "a@example.com" } }, save: progress(1400), read: () => pending });
        h.context.save.profile.userId = "A"; await h.Auth.init(); const first = h.SaveSystem.sync(); const second = h.SaveSystem.pushNow();
        ok(h.reads.length === 1 && h.writes.length === 0, "an explicit push waits for the in-flight cloud read");
        release({ data: null, error: null }); await Promise.all([first, second]);
        ok(h.writes.length >= 1 && h.writes.every(w => w.user_id === "A"), "a queued push uploads only after reconciliation");
    }
    {
        let calls = 0;
        const h = harness({ session: { user: { id: "A", email: "a@example.com" } }, save: progress(1400), write: () => { calls++; return Promise.resolve({ error: { message: "offline" } }); } });
        h.context.save.profile.userId = "A"; await h.Auth.init(); await h.SaveSystem.sync(); await h.SaveSystem.pushNow(); await h.SaveSystem.pushNow();
        ok(calls <= 3 && h.SaveSystem.status === "error", "failed uploads are retryable without an infinite retry loop");
    }
    {
        let release, block = false; const pending = new Promise(resolve => { release = resolve; });
        const h = harness({ session: { user: { id: "A", email: "a@example.com" } }, save: progress(1400), write: () => block && h.writes.length === 2 ? pending : Promise.resolve({ error: null }) });
        h.context.save.profile.userId = "A"; await h.Auth.init(); await h.SaveSystem.sync(); block = true;
        const first = h.SaveSystem.pushNow(); h.context.save.coins = 1550; h.SaveSystem.schedulePush(); const second = h.SaveSystem.pushNow();
        release({ error: null }); await Promise.all([first, second]);
        ok(h.writes.length >= 2 && h.writes[h.writes.length - 1].data.coins === 1550, "an edit during an upload queues a newer revision instead of losing it");
    }
    console.log("\n" + pass + " passed, " + fail + " failed");
    process.exitCode = fail ? 1 : 0;
})();
