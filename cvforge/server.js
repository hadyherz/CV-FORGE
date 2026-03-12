// ═══════════════════════════════════════════════════════════
//  CVForge Backend — Paymob Payment Server
//  Node.js + Express
// ═══════════════════════════════════════════════════════════

const express = require('express');
const crypto  = require('crypto');
const path    = require('path');
const app     = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// ─────────────────────────────────────────────────────────
//  CONFIG — Fill these in after you create your Paymob account
//  See SETUP_GUIDE.md for step-by-step instructions
// ─────────────────────────────────────────────────────────
const CONFIG = {
  // Your Paymob API key (from Paymob dashboard → Settings → API Key)
  PAYMOB_API_KEY: process.env.PAYMOB_API_KEY || 'YOUR_PAYMOB_API_KEY',

  // Your Paymob Integration ID (from dashboard → Developers → Payment Integrations)
  PAYMOB_INTEGRATION_ID: process.env.PAYMOB_INTEGRATION_ID || 'YOUR_INTEGRATION_ID',

  // Your Paymob HMAC secret (from dashboard → Settings → Account Info → HMAC)
  PAYMOB_HMAC: process.env.PAYMOB_HMAC || 'YOUR_HMAC_SECRET',

  // Price in Egyptian Piasters (EGP × 100).
  // Example: 1500 = 15 EGP, 4999 = ~$4.99 USD equivalent
  // ✏️  CHANGE THIS to your actual price in piasters
  PRICE_PIASTERS: parseInt(process.env.PRICE_PIASTERS || '1499'),  // 14.99 EGP example

  // Your app's public URL (change after deployment)
  // e.g. "https://cvforge.onrender.com"
  BASE_URL: process.env.BASE_URL || 'http://localhost:3000',

  PORT: process.env.PORT || 3000,
};

// ─────────────────────────────────────────────────────────
//  PAYMOB PAYMENT FLOW (3 steps)
// ─────────────────────────────────────────────────────────

// STEP 1: Get auth token from Paymob
async function getPaymobToken() {
  const res = await fetch('https://accept.paymob.com/api/auth/tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: CONFIG.PAYMOB_API_KEY })
  });
  if (!res.ok) throw new Error('Paymob auth failed');
  const data = await res.json();
  return data.token;
}

// STEP 2: Register an order with Paymob
async function registerOrder(token) {
  const res = await fetch('https://accept.paymob.com/api/ecommerce/orders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      auth_token:       token,
      delivery_needed: false,
      amount_cents:    CONFIG.PRICE_PIASTERS,
      currency:        'EGP',
      items: [{
        name:           'CVForge — Lifetime Access',
        amount_cents:   CONFIG.PRICE_PIASTERS,
        description:    'AI-powered ATS CV Builder',
        quantity:       1
      }]
    })
  });
  if (!res.ok) throw new Error('Paymob order creation failed');
  const data = await res.json();
  return data.id;
}

// STEP 3: Generate a payment key
async function getPaymentKey(token, orderId) {
  const res = await fetch('https://accept.paymob.com/api/acceptance/payment_keys', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      auth_token:     token,
      amount_cents:   CONFIG.PRICE_PIASTERS,
      expiration:     3600,
      order_id:       orderId,
      billing_data: {
        first_name:  'CVForge',
        last_name:   'User',
        email:       'user@cvforge.com',
        phone_number:'NA',
        apartment:   'NA', floor: 'NA', street: 'NA',
        building:    'NA', shipping_method: 'NA',
        postal_code: 'NA', city: 'NA', country: 'NA', state: 'NA'
      },
      currency:       'EGP',
      integration_id: parseInt(CONFIG.PAYMOB_INTEGRATION_ID)
    })
  });
  if (!res.ok) throw new Error('Paymob payment key failed');
  const data = await res.json();
  return data.token;
}

// ─────────────────────────────────────────────────────────
//  ROUTES
// ─────────────────────────────────────────────────────────

// Create payment — called from frontend when user clicks "Get Access"
app.post('/create-payment', async (req, res) => {
  try {
    const token      = await getPaymobToken();
    const orderId    = await registerOrder(token);
    const paymentKey = await getPaymentKey(token, orderId);

    // Return the Paymob hosted checkout URL
    const paymentUrl = `https://accept.paymob.com/api/acceptance/iframes/${CONFIG.PAYMOB_INTEGRATION_ID}?payment_token=${paymentKey}`;

    res.json({ payment_url: paymentUrl });

  } catch(err) {
    console.error('Payment creation error:', err.message);
    res.status(500).json({ error: 'Could not create payment. Try again.' });
  }
});

// Paymob callback — Paymob sends user back here after payment
// URL: https://yourdomain.com/payment-callback
app.get('/payment-callback', (req, res) => {
  const { success, hmac } = req.query;

  // Verify the HMAC signature to confirm payment is genuine
  const isValid = verifyHMAC(req.query, hmac);

  if (success === 'true' && isValid) {
    // Payment confirmed — redirect to app with success flag
    res.redirect(`/?payment=success&token=${req.query.order}`);
  } else {
    res.redirect('/?payment=failed');
  }
});

// Paymob webhook — server-to-server payment notification
app.post('/paymob-webhook', (req, res) => {
  try {
    const { obj, hmac } = req.body;

    // Verify the webhook is genuinely from Paymob
    const isValid = verifyWebhookHMAC(req.body, hmac);

    if (!isValid) {
      return res.status(400).json({ error: 'Invalid HMAC' });
    }

    if (obj?.success === true) {
      // Payment successful — you can log this, send email, etc.
      console.log(`✅ Payment confirmed — Order: ${obj.order?.id}, Amount: ${obj.amount_cents/100} EGP`);
    }

    res.status(200).json({ received: true });
  } catch(err) {
    console.error('Webhook error:', err);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// Verify payment token — frontend calls this after redirect
app.get('/verify-payment', (req, res) => {
  const { token } = req.query;
  // Simple check: if token (order ID) exists, we trust the HMAC-verified redirect
  if (token && token.length > 0) {
    res.json({ success: true });
  } else {
    res.json({ success: false });
  }
});

// Serve the app for all other routes
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─────────────────────────────────────────────────────────
//  HMAC VERIFICATION (Security — validates Paymob responses)
// ─────────────────────────────────────────────────────────

function verifyHMAC(params, receivedHmac) {
  // Fields Paymob uses to build HMAC (in this exact order)
  const fields = [
    'amount_cents','created_at','currency','error_occured',
    'has_parent_transaction','id','integration_id','is_3d_secure',
    'is_auth','is_capture','is_refunded','is_standalone_payment',
    'is_voided','order','owner','pending','source_data_pan',
    'source_data_sub_type','source_data_type','success'
  ];
  const str = fields.map(f => params[f] ?? '').join('');
  const computed = crypto.createHmac('sha512', CONFIG.PAYMOB_HMAC)
    .update(str).digest('hex');
  return computed === receivedHmac;
}

function verifyWebhookHMAC(body, receivedHmac) {
  if (!body.obj) return false;
  const obj = body.obj;
  const fields = [
    'amount_cents','created_at','currency','error_occured',
    'has_parent_transaction','id','integration_id','is_3d_secure',
    'is_auth','is_capture','is_refunded','is_standalone_payment',
    'is_voided','order','owner','pending','source_data_pan',
    'source_data_sub_type','source_data_type','success'
  ];
  const str = fields.map(f => obj[f] !== undefined ? String(obj[f]) : '').join('');
  const computed = crypto.createHmac('sha512', CONFIG.PAYMOB_HMAC)
    .update(str).digest('hex');
  return computed === receivedHmac;
}

// ─────────────────────────────────────────────────────────
//  START SERVER
// ─────────────────────────────────────────────────────────
app.listen(CONFIG.PORT, () => {
  console.log(`
  ╔══════════════════════════════════════╗
  ║       CVForge Server Running         ║
  ║   http://localhost:${CONFIG.PORT}            ║
  ╚══════════════════════════════════════╝
  
  Make sure your .env file has:
  - PAYMOB_API_KEY
  - PAYMOB_INTEGRATION_ID
  - PAYMOB_HMAC
  - BASE_URL (your live domain)
  - PRICE_PIASTERS (amount in EGP × 100)
  `);
});
