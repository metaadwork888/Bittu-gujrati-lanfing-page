/**
 * api/tap.js — Vercel serverless function (Node, no framework).
 *
 * Receives a fire-and-forget ping when the landing page's Telegram
 * join button is tapped:
 *
 *     POST /api/tap?c=<campaign>   body (JSON): {"event_id": "...", "fbp": "...", "fbc": "..."}
 *     ->  204 (always, fail-open)
 *
 * Two jobs, both fail-open (a failure never affects the response):
 *  1. Increment the per-day, per-campaign tap counter in Upstash Redis:
 *         btr:taps:<YYYY-MM-DD>:<campaign>
 *     The campaign tag comes from the ?c= query parameter (older page
 *     versions sent it in the JSON body as "c" — both are accepted);
 *     anything missing or malformed is recorded as "direct".
 *  2. Send a server-side Lead to the Meta Conversions API for the
 *     'Bittu gt pixal' dataset (1683082056629784), using the SAME
 *     event_id the page passed to the browser pixel — Meta dedupes
 *     the browser + server pair into a single Lead.
 *
 * Required env (Vercel project settings):
 *   UPSTASH_REDIS_REST_URL       https://<db>.upstash.io
 *   UPSTASH_REDIS_REST_TOKEN     <rest token>
 *   META_CAPI_TOKEN              <dataset CAPI access token>
 */

/** One Upstash REST call: POST the command array, Bearer auth. */
async function redisCommand(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Upstash env not configured');

  const res = await fetch(`${url}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  const data = await res.json();
  if (data && data.error) throw new Error(`Upstash error: ${data.error}`);
  return data;
}

/** Today's date in Asia/Kolkata (YYYY-MM-DD). */
function istDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/** Body as an object, however Vercel delivered it. Never throws. */
function bodyObject(req) {
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      body = {};
    }
  }
  return body && typeof body === 'object' ? body : {};
}

/** Campaign tag: query param first, then body; short slug, else "direct". */
function campaignOf(req, body) {
  let c = '';
  if (req.query && typeof req.query.c === 'string') c = req.query.c;
  if (!c && typeof body.c === 'string') c = body.c;
  c = c.toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(c) ? c : 'direct';
}

/**
 * Server-side Lead via Meta Conversions API. Uses the page-supplied
 * event_id so Meta dedupes it against the browser pixel Lead.
 * Never throws.
 */
async function sendCapiLead(req, body) {
  const token = process.env.META_CAPI_TOKEN;
  if (!token) return;
  if (!body || typeof body.event_id !== 'string' || !body.event_id) return;

  const userData = {};
  if (typeof body.fbp === 'string' && body.fbp) userData.fbp = body.fbp;
  if (typeof body.fbc === 'string' && body.fbc) userData.fbc = body.fbc;
  const fwd = (req.headers && req.headers['x-forwarded-for']) || '';
  const ip = String(fwd).split(',')[0].trim();
  if (ip) userData.client_ip_address = ip;
  if (req.headers && req.headers['user-agent']) {
    userData.client_user_agent = req.headers['user-agent'];
  }

  const payload = {
    data: [
      {
        event_name: 'Lead',
        event_time: Math.floor(Date.now() / 1000),
        event_id: body.event_id,
        action_source: 'website',
        event_source_url:
          (req.headers && req.headers.referer) ||
          'https://gt-td-education.vercel.app/',
        user_data: userData,
      },
    ],
  };

  const res = await fetch(
    `https://graph.facebook.com/v21.0/1683082056629784/events?access_token=${encodeURIComponent(token)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  const data = await res.json().catch(() => null);
  if (!res.ok || (data && data.error)) {
    throw new Error(
      `CAPI error: ${data && data.error ? data.error.message : res.status}`
    );
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  const body = bodyObject(req);

  try {
    const camp = campaignOf(req, body);
    const key = `btr:taps:${istDate()}:${camp}`;
    const data = await redisCommand(['INCR', key]);
    if (data && data.result === 1) {
      await redisCommand(['EXPIRE', key, 60 * 24 * 60 * 60]);
    }
  } catch (err) {
    // Fail-open: a counting failure must never affect the visitor.
    console.error(`[tap] redis incr failed: ${err.message}`);
  }

  try {
    await sendCapiLead(req, body);
  } catch (err) {
    // Fail-open: a CAPI failure must never affect the counter or response.
    console.error(`[tap] CAPI lead failed: ${err.message}`);
  }

  res.status(204).end();
};
