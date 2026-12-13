import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import Stripe from 'https://esm.sh/stripe@13.5.0';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, {
  apiVersion: '2023-10-16',
});

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false } }
);

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) throw new Error('Unauthorized');

    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: userError } = await supabase.auth.getUser(token);
    if (userError || !user) throw new Error('Invalid user');

    // --- OPTIMISATION 1 : Jointure DB en une seule passe ---
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('organization_id, role, organizations(stripe_customer_id, plan_type)')
      .eq('id', user.id)
      .single();

    if (profileError || !profile?.organization_id) throw new Error('Organization not found');
    if (!['org_admin', 'super_admin'].includes(profile.role)) {
      const error = new Error('Forbidden');
      (error as Error & { status?: number }).status = 403;
      throw error;
    }
    const org = profile.organizations;

    // Lire le plan demandé
    const { plan = 'starter' } = await req.json();
    const priceByPlan: Record<string, string | undefined> = {
      starter: Deno.env.get('STRIPE_STARTER_PRICE_ID'),
    };
    const priceId = priceByPlan[plan];
    if (!priceId) throw new Error('Invalid or unavailable plan');

    let trialDays = 0;
    if (org.plan_type === 'free') {
      const { data: settings, error: settingsError } = await supabase
        .from('system_settings')
        .select('trial_days')
        .eq('id', 1)
        .maybeSingle();
      if (settingsError) throw settingsError;
      trialDays = Number.isInteger(settings?.trial_days)
        ? Math.max(0, settings.trial_days)
        : 14;
    }

    // URL de retour après paiement (admin dashboard par défaut)
    const frontendUrl = Deno.env.get('FRONTEND_URL') || 'http://localhost:5173';
    const resolvedSuccessUrl = `${frontendUrl}/admin/settings?session_id={CHECKOUT_SESSION_ID}&payment=success`;
    const resolvedCancelUrl = `${frontendUrl}/admin`;

    let customerId = org.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        metadata: { organization_id: profile.organization_id },
      });
      customerId = customer.id;
      await supabase
        .from('organizations')
        .update({ stripe_customer_id: customerId })
        .eq('id', profile.organization_id);
    }

    // --- OPTIMISATION 2 : Metadata de plan explicite ---
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      mode: 'subscription',
      success_url: resolvedSuccessUrl,
      cancel_url: resolvedCancelUrl,
      subscription_data: {
        ...(trialDays > 0 ? { trial_period_days: trialDays } : {}),
        metadata: { 
            organization_id: profile.organization_id,
            plan_type: plan
        }
      },
      metadata: {
        organization_id: profile.organization_id,
        plan_type: plan // Used by the checkout.session.completed webhook.
      },
    });

    return new Response(JSON.stringify({ url: session.url }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('Checkout error:', err.message);
    return new Response(JSON.stringify({ error: err.message }), {
      status: (err as Error & { status?: number }).status || 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
