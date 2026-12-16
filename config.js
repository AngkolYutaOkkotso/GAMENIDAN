/* Fill these in from Supabase -> Project Settings -> API.
   The anon key is SAFE to expose in the browser (Row Level Security protects data).
   Leave the placeholders and the game still works, local-only. */
window.MILO_CONFIG = {
    SUPABASE_URL: "https://damuvbgxmvkuvextkmti.supabase.co",
    SUPABASE_ANON_KEY: "sb_publishable_44sRzjfbSiPG640qJHPC6A_fWBv6rmW",
    ALLOW_GUEST_CLOUD: true,            // try anonymous cloud saves; guests always fall back to local if unavailable
    PROVIDERS: ["google"]              // buttons shown in the account panel
};
