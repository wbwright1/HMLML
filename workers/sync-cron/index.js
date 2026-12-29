const DAILY_CRON = "20 10 * * *";

const worker = {
  /** Calls the matching sync endpoint; throws on failure so Cloudflare logs the run as failed. */
  async scheduled(event, env) {
    const path = event.cron === DAILY_CRON ? "/api/sync-daily" : "/api/sync-hourly";
    const res = await fetch(`${env.SITE_URL}${path}`, {
      headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`${path} returned ${res.status}: ${body.slice(0, 500)}`);
    console.log(`${path} ok`, body.slice(0, 500));
  },
};

export default worker;
