/**
 * api/view.js — Vercel serverless function (Node, no framework).
 *
 * Receives a fire-and-forget page-view ping from the landing page on
 * load and increments per-day counters in Upstash Redis:
 *
 *     POST /api/view   body (optional JSON): {"c": "<campaign>"}
 *     ->  204 (always, fail-open)
 *
 * Redis keys (date in Asia/Kolkata, 60-day TTL):
 *     bviews:<YYYY-MM-DD>                 legacy daily total (unchanged)
 *     btr:views:<YYYY-MM-DD>:<campaign>   per-campaign views (tracking)
 *
 * The campaign tag comes from the ad URL parameter (?c=bq|bq3|bq4);
 * anything missing or malformed is recorded as "direct". The ping
 * changes nothing for the visitor: no redirect, no body, no waiting.
 *
 * Required env (Vercel project settings, same as api/click.js):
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
    const date = istDate();
    const legacyKey = `bviews:${date}`;
    const data = await redisCommand(['INCR', legacyKey]);
    if (data && data.result === 1) {
      // First view of the day: give the counter a 60-day life.
      await redisCommand(['EXPIRE', legacyKey, 60 * 24 * 60 * 60]);
    }
    const campKey = `btr:views:${date}:${camp}`;
    const cdata = await redisCommand(['INCR', campKey]);
    if (cdata && cdata.result === 1) {
      await redisCommand(['EXPIRE', campKey, 60 * 24 * 60 * 60]);
    }
  } catch (err) {
    // Fail-open: a counting failure must never affect the visitor.
    console.error(`[view] redis incr failed: ${err.message}`);
  }

  res.status(204).end();
};
