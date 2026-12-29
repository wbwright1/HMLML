"use client";

import { useState } from "react";
import Image from "next/image";

/**
 * A player's transparent bust for the title game poster. Client-side only for
 * onError: a player with no photo is left out of the crowd rather than shown
 * as a broken image. Decorative, since the lineup under the poster names
 * everyone in it.
 */
export function PlayerCutout({ playerId, className = "" }: { playerId: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <Image
      src={`https://sleepercdn.com/content/nfl/players/${playerId}.jpg`}
      alt=""
      width={350}
      height={254}
      loading="eager"
      className={className}
      onError={() => setFailed(true)}
    />
  );
}
