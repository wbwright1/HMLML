"use client";

import { useState } from "react";
import Image from "next/image";
import type { StarterPhase } from "@/lib/hub/title-game";

/**
 * A player's transparent bust for the title game poster. Client-side only for
 * onError: a player with no photo is left out of the crowd rather than shown
 * as a broken image. Decorative, since the lineup under the poster names
 * everyone in it.
 */
export function PlayerCutout({
  playerId,
  phase,
  className = "",
}: {
  playerId: string;
  /** Shades him by where his game stands; omit for no shading. */
  phase?: StarterPhase;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <Image
      src={`https://sleepercdn.com/content/nfl/players/${playerId}.jpg`}
      alt=""
      width={350}
      height={254}
      loading="eager"
      data-phase={phase}
      className={className}
      onError={() => setFailed(true)}
    />
  );
}
