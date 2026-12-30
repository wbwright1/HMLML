const PATHS = {
  "*/2 * * * *": "/api/sync-live",
  "0 * * * *": "/api/sync-hourly",
  "20 10 * * *": "/api/sync-daily",
};

const worker = {
  /** Calls the matching sync endpoint; throws on failure so Cloudflare logs the run as failed. */
  async scheduled(event, env) {
    const path = PATHS[event.cron];
    if (!path) throw new Error(`No endpoint for cron "${event.cron}"`);
    const res = await fetch(`${env.SITE_URL}${path}`, {
      headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`${path} returned ${res.status}: ${body.slice(0, 500)}`);
    console.log(`${path} ok`, body.slice(0, 500));
  },
};

export default worker;
