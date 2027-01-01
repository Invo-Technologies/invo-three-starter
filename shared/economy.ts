/**
 * INVO: your game's economy, in one place. The server enforces it (prices, limits, who owns
 * what) and the browser shows it, so edit it here and both sides agree.
 *
 * - PREMIUM currency ("Gems") is your game's INVO currency. Players buy it with real money
 *   through INVO's hosted checkout; INVO holds it. Its name should match the currency you
 *   created in the INVO console.
 * - SOFT currency ("Shards") is earned by playing and kept in your server's own ledger.
 * - Items cost one or the other. When a player spends Gems, 95% of the price is yours and 5%
 *   is INVO's fee. INVO works it out; nothing here needs to do that maths.
 * - A Gem pack costs at least $2.99: INVO refuses a smaller card purchase. `amount` is only
 *   the number shown on the pack. INVO credits 10 Gems per dollar, unless your currency has
 *   another rate, so keep the two in step.
 */
import type { GameEconomyConfig } from "@invonetwork/web-sdk/game";

/** Item ids the game code checks. Keep them in sync with `items` below. */
export const ITEMS = {
  /** Premium cosmetic: a halo of light that floats above the player. */
  crown: "crown_of_light",
  /** Soft upgrade: pulls shards in from further away, stacks up to 3. */
  magnet: "shard_magnet",
} as const;

export const economy: GameEconomyConfig = {
  premium: {
    name: "Gems",
    packs: [
      { id: "gems_small", name: "Handful of Gems", usdAmount: "3.00", amount: 30 },
      { id: "gems_large", name: "Chest of Gems", usdAmount: "10.00", amount: 100 },
    ],
  },
  soft: {
    name: "Shards",
    startingBalance: 20,
  },
  items: [
    {
      id: ITEMS.crown,
      name: "Crown of Light",
      description: "A golden halo that floats above you. Purely cosmetic.",
      category: "cosmetic",
      currency: "premium",
      price: 80,
      color: "#F4C04A",
      icon: "♛",
    },
    {
      id: ITEMS.magnet,
      name: "Shard Magnet",
      description: "Pulls shards in from further away. Stacks up to 3.",
      category: "upgrade",
      currency: "soft",
      price: 25,
      maxOwned: 3,
      color: "#3FD0C9",
      icon: "◎",
    },
  ],
};
