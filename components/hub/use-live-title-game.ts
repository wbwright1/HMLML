"use client";

import { useEffect, useState } from "react";
import type { LiveTitleGame } from "@/lib/queries/title-game";
import { shouldPoll } from "@/lib/hub/title-game";

const POLL_INTERVAL = 30_000;

/** Today in US Eastern, the zone NFL game dates are given in. */
const nflToday = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

/**
 * Live numbers for the championship stage on an ISR-cached page. Asks once on
 * load (lineups change between syncs), then every 30 seconds while a starter's
 * game is on or due today. Stops while the tab is hidden and catches up when it
 * returns. A failed poll leaves the last good numbers up.
 */
export function useLiveTitleGame(enabled: boolean): LiveTitleGame | null {
  const [live, setLive] = useState<LiveTitleGame | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      clearTimeout(timer);
      let again = true;
      try {
        const res = await fetch("/api/title-game");
        if (res.ok) {
          const data: LiveTitleGame | null = (await res.json())?.data ?? null;
          if (!active) return;
          if (data) setLive(data);
          again = data != null && shouldPoll(data.teams.flatMap((t) => t.starters), nflToday());
        }
      } catch {
        // Keep the last known numbers; the next poll tries again.
      }
      if (active && again && !document.hidden) {
        clearTimeout(timer);
        timer = setTimeout(poll, POLL_INTERVAL);
      }
    };
    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else void poll();
    };

    void poll();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled]);

  return live;
}
