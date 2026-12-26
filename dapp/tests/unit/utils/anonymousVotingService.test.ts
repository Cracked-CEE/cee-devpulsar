import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  createAnonymousVotingService,
  type TansuClientProvider,
  type TansuContractClient,
} from "../../../src/utils/anonymousVoting";
import { createSingletonTansuClientProvider } from "../../../src/contracts/tansuClientProvider";
import { VoteType } from "../../../src/types/proposal";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeMockClient(
  overrides: Partial<Record<string, ReturnType<typeof vi.fn>>> = {},
): TansuContractClient {
  return {
    get_anonymous_voting_config:
      overrides.get_anonymous_voting_config ??
      vi.fn().mockResolvedValue({ result: { public_key: "PUBKEY_1" } }),
    get_proposal:
      overrides.get_proposal ??
      vi.fn().mockResolvedValue({
        result: {
          proposer: "GPROPOSER",
          vote_data: {
            votes: [
              [
                "AnonymousVote",
                {
                  address: "GPROPOSER",
                  weight: 5,
                  encrypted_votes: ["1", "0", "0"],
                  encrypted_seeds: ["7", "0", "0"],
                },
              ],
            ],
          },
        },
      }),
    get_max_weight:
      overrides.get_max_weight ?? vi.fn().mockResolvedValue({ result: 5 }),
    proof: overrides.proof ?? vi.fn().mockResolvedValue({ result: true }),
  } as unknown as TansuContractClient;
}

describe("createSingletonTansuClientProvider", () => {
  it("does not invoke loader until getClient() is called (SSR-safe)", async () => {
    const client = makeMockClient();
    const loader = vi.fn().mockResolvedValue(client);

    const provider = createSingletonTansuClientProvider(loader);
    expect(loader).not.toHaveBeenCalled();

    const first = await provider.getClient();
    const second = await provider.getClient();

    expect(loader).toHaveBeenCalledTimes(1);
    expect(first).toBe(client);
    expect(second).toBe(client);
  });

  it("coalesces concurrent getClient() calls into a single loader invocation", async () => {
    const client = makeMockClient();
    const loader = vi.fn(
      () =>
        new Promise<TansuContractClient>((resolve) =>
          setTimeout(() => resolve(client), 10),
        ),
    );

    const provider = createSingletonTansuClientProvider(loader);
    const [a, b, c] = await Promise.all([
      provider.getClient(),
      provider.getClient(),
      provider.getClient(),
    ]);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(a).toBe(client);
    expect(b).toBe(client);
    expect(c).toBe(client);
  });

  it("resets cached promise on loader rejection so a subsequent call retries", async () => {
    const client = makeMockClient();
    const loader = vi
      .fn<() => Promise<TansuContractClient>>()
      .mockRejectedValueOnce(new Error("transient load failure"))
      .mockResolvedValueOnce(client);

    const provider = createSingletonTansuClientProvider(loader);

    await expect(provider.getClient()).rejects.toThrow(
      "transient load failure",
    );
    await expect(provider.getClient()).resolves.toBe(client);
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

describe("createAnonymousVotingService", () => {
  it("removes per-call dynamic import of soroban_tansu from anonymousVoting.ts", () => {
    const sourcePath = path.resolve(
      __dirname,
      "../../../src/utils/anonymousVoting.ts",
    );
    const source = readFileSync(sourcePath, "utf8");
    expect(source).not.toContain('import("../contracts/soroban_tansu")');
    expect(source).not.toContain("function getTansu");
  });

  it("defers client resolution until a service method is invoked", () => {
    const getClient = vi.fn();
    const provider: TansuClientProvider = { getClient };

    createAnonymousVotingService(provider);
    expect(getClient).not.toHaveBeenCalled();
  });

  it("calls get_anonymous_voting_config through the injected client provider", async () => {
    const getConfig = vi
      .fn()
      .mockResolvedValue({ result: { public_key: "EXPECTED_KEY" } });
    const mockClient = makeMockClient({
      get_anonymous_voting_config: getConfig,
    });
    const service = createAnonymousVotingService(
      createSingletonTansuClientProvider(async () => mockClient),
    );

    await expect(
      service.validateAnonymousKeyForProject("demo", "EXPECTED_KEY"),
    ).resolves.toBeUndefined();

    expect(getConfig).toHaveBeenCalledTimes(1);
  });

  it("reports missing anonymous voting config cleanly", async () => {
    const mockClient = makeMockClient({
      get_anonymous_voting_config: vi
        .fn()
        .mockRejectedValue(new Error("HostError: NoAnonymousVotingConfig")),
    });
    const service = createAnonymousVotingService(
      createSingletonTansuClientProvider(async () => mockClient),
    );

    await expect(
      service.validateAnonymousKeyForProject("demo", "ANY_KEY"),
    ).rejects.toThrow("Anonymous voting is not configured for this project");
  });

  it("computes anonymous voting data and verifies proof using injected provider", async () => {
    const mockClient = makeMockClient();
    const loader = vi.fn().mockResolvedValue(mockClient);
    const service = createAnonymousVotingService(
      createSingletonTansuClientProvider(loader),
    );

    const data = await service.computeAnonymousVotingData(
      "demo",
      1,
      "unused-key",
      true,
    );

    expect(loader).toHaveBeenCalledTimes(1);
    expect(data.tallies).toEqual([5n, 0n, 0n]);
    expect(data.seeds).toEqual([35n, 0n, 0n]);
    expect(data.voteCounts).toEqual([1, 0, 0]);
    expect(data.voteStatus.approve).toEqual({
      voteType: VoteType.APPROVE,
      score: 5,
      voters: [],
    });
    expect(data.proofOk).toBe(true);
    expect(data.proofErrorMessage).toBeNull();
  });
});
