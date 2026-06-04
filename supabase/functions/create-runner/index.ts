// Edge Function: create-runner
//
// Security fix C3 — admin user creation must NOT happen on the client.
// `supabase.auth.admin.createUser` requires the service_role key, which bypasses
// all RLS and must never ship in the mobile app. This function runs server-side:
//   1. Verifies the CALLER is an authenticated admin (from their JWT, via RLS).
//   2. Only then uses the service_role key (injected by Supabase, never exposed
//      to clients) to create the runner account and assign the 'runner' role.
//
// Deploy:  supabase functions deploy create-runner
// (SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY are provided by
//  the Supabase runtime — no manual secrets needed.)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

const isValidEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const isValidPassword = (p: string) => typeof p === 'string' && p.length >= 8 && /\d/.test(p);

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
  const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
  const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

  // ── 1. Authenticate the caller and confirm they are an admin ──
  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) return json({ error: 'Unauthorized' }, 401);

  const callerClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });

  const { data: { user: caller }, error: callerErr } = await callerClient.auth.getUser();
  if (callerErr || !caller) return json({ error: 'Unauthorized' }, 401);

  // RLS ("Users can view own role") ensures this only returns the caller's row.
  const { data: callerRole } = await callerClient
    .from('user_roles')
    .select('role')
    .eq('user_id', caller.id)
    .eq('role', 'admin')
    .maybeSingle();

  if (!callerRole) return json({ error: 'Forbidden — admin only' }, 403);

  // ── 2. Validate input ──
  let body: { email?: string; password?: string; full_name?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }
  const email = (body.email ?? '').trim().toLowerCase();
  const password = body.password ?? '';
  const fullName = (body.full_name ?? '').trim().slice(0, 120);
  if (!isValidEmail(email)) return json({ error: 'Invalid email' }, 400);
  if (!isValidPassword(password)) return json({ error: 'Password must be 8+ chars with a number' }, 400);
  if (!fullName) return json({ error: 'Name is required' }, 400);

  // ── 3. Create the runner with the service-role key (server-side only) ──
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: created, error: createErr } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });
  if (createErr || !created?.user) {
    return json({ error: createErr?.message ?? 'Failed to create user' }, 400);
  }

  const { error: roleErr } = await admin
    .from('user_roles')
    .insert({ user_id: created.user.id, role: 'runner' });
  if (roleErr) {
    // roll back the auth user so we don't leave an account with no role
    await admin.auth.admin.deleteUser(created.user.id);
    return json({ error: 'Failed to assign runner role' }, 400);
  }

  return json({ id: created.user.id, email });
});
