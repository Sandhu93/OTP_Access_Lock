// Demo configuration. Everything the app needs to reach the backend lives in this file.
//
// MOBILE_PUBLIC_ORIGIN is the Cloudflare Worker API base URL (https only: Android blocks cleartext).
// mobile/scripts/build-demo-apk.ps1 -ApiUrl https://... rewrites this single line before building.
export const MOBILE_PUBLIC_ORIGIN = 'https://access-lock-api.sandeep-bkadam9.workers.dev';

// Supabase Auth (email + password sign-in). The publishable key is safe to ship in the app.
export const SUPABASE_URL = 'https://ivtaaeamrnzxphftnpjy.supabase.co';
export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_HTn0HcmpGTxh9n8x_FT9Gg_bD49fO5Y';
