// Contract-client boundary for Soroban Tansu.
//
// Module-graph audit note:
// `soroban_tansu.ts` only depends on `packages/tansu` and `utils/envAssert.ts`,
// so there is no circular dependency with `utils/anonymousVoting.ts`.
// However, `soroban_tansu.ts` executes `assertEnv()` and instantiates
// `new Client.Client(...)` at module evaluation time. Keeping the default loader
// behind this provider ensures Astro SSR and unit tests never eagerly evaluate
// the contract client during server render, while caching the resolved client
// as a singleton so consumers never pay a per-call dynamic import.

export type TansuContractClient = typeof import("./soroban_tansu").default;

export interface TansuClientProvider {
  getClient(): Promise<TansuContractClient>;
}

/**
 * Create a singleton `TansuClientProvider` that resolves the client at most
 * once and reuses the cached promise for subsequent calls. If loading fails,
 * the cached promise is cleared so a subsequent call can retry.
 */
export function createSingletonTansuClientProvider(
  loader: () => Promise<TansuContractClient> = async () => {
    const mod = await import("./soroban_tansu");
    return mod.default;
  },
): TansuClientProvider {
  let clientPromise: Promise<TansuContractClient> | null = null;

  return {
    getClient(): Promise<TansuContractClient> {
      if (!clientPromise) {
        clientPromise = loader().catch((err) => {
          clientPromise = null;
          throw err;
        });
      }
      return clientPromise;
    },
  };
}

/**
 * Default module-level singleton provider used by top-level helpers.
 * Never loads or instantiates the Soroban client until `getClient()` is called
 * on the client side, keeping Astro SSR completely free of contract setup.
 */
export const defaultTansuClientProvider: TansuClientProvider =
  createSingletonTansuClientProvider();
