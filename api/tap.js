/**
 * api/tap.js — Vercel serverless function (Node, no framework).
 *
 * Receives a fire-and-forget ping when the landing page's Telegram
 * join button is tapped, and increments a per-day, per-campaign
 * counter in Upstash Redis:
 *
 *     POST /api/tap   body (JSON): {"c": "<campaign>"}
 *     ->  204 (always, fail-open)
 *
 * Redis key (date in Asia/Kolkata, 60-day TTL):
 *     btr:taps:<YYYY-MM-DD>:<campaign>
 *
 * The campaign tag comes from the ad URL parameter (?c=bq|bq3|bq4);
 * anything missing or malformed is recorded as "direct". Together
 * with btr:views (api/view.js) and the observer bot's btr:req/btr:join
 * counters, this gives the full per-campaign funnel:
 * views -> taps -> join requests -> confirmed joins.
 *
 * Required env (Vercel project settings, same as api/view.js):
 *   UPSTASH_REDIS_REST_URL       https://<db>.upstash.io
 *   UPSTASH_REDIS_REST_TOKEN     <rest token>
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

/** Campaign tag: short lowercase slug, else "direct". */
function campaignOf(body) {
  const c = typeof body.c === 'string' ? body.c.toLowerCase() : '';
  return /^[a-z0-9]{1,12}$/.test(c) ? c : 'direct';
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  try {
    const camp = campaignOf(bodyObject(req));
    const key = `btr:taps:${istDate()}:${camp}`;
    const data = await redisCommand(['INCR', key]);
    if (data && data.result === 1) {
      await redisCommand(['EXPIRE', key, 60 * 24 * 60 * 60]);
    }
  } catch (err) {
    // Fail-open: a counting failure must never affect the visitor.
    console.error(`[tap] redis incr failed: ${err.message}`);
  }

  res.status(204).end();
};
