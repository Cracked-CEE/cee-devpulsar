import { describe, it, expect, vi } from "vitest";
import {
  accumulateTallies,
  buildAnonymousTallyPipeline,
  composeStages,
  createAccumulateTalliesStage,
  createDecryptVotesStage,
  createFetchProposalStage,
  createNormalizeVotesStage,
  createVerifyProofStage,
  decryptVoter,
  deriveProjectKey,
  extractProposerAddress,
  getVoteTagAndData,
  normalizeVote,
  verifyProof,
  type AnonymousVotingData,
  type DecodedVote,
  type NormalizedAnonymousVote,
  type TansuTallyClient,
  type TallyPipelineStage,
} from "../../../src/utils/anonymousVoting";
import { VoteType } from "../../../src/types/proposal";
import { Badge } from "../../../packages/tansu/dist";
import {
  VoteCiphertextAuthError,
  encryptWithPublicKey,
  generateRSAKeyPair,
  generateVoterSigningKeyPair,
  packSignedCiphertext,
  encryptAndSignVote,
} from "../../../src/utils/crypto";

describe("normalizeVote stage helpers", () => {
  it("extracts proposer addresses from string, object.address, object.value, and nullish shapes", () => {
    expect(extractProposerAddress("GPROPOSER")).toBe("GPROPOSER");
    expect(extractProposerAddress({ address: "GADDR" })).toBe("GADDR");
    expect(extractProposerAddress({ value: "GVAL" })).toBe("GVAL");
    expect(extractProposerAddress(null)).toBe("");
    expect(extractProposerAddress(undefined)).toBe("");
  });

  it("normalizes tuple, { tag, values }, and { tag, data } SDK vote shapes", () => {
    const payload = { address: "GVOTER1", encrypted_votes: ["1", "0", "0"] };

    expect(getVoteTagAndData(["AnonymousVote", payload])).toEqual({
      tag: "AnonymousVote",
      data: payload,
    });
    expect(
      getVoteTagAndData({ tag: "AnonymousVote", values: [payload] }),
    ).toEqual({
      tag: "AnonymousVote",
      data: payload,
    });
    expect(getVoteTagAndData({ tag: "AnonymousVote", data: payload })).toEqual({
      tag: "AnonymousVote",
      data: payload,
    });
    expect(getVoteTagAndData(null)).toEqual({ tag: "", data: null });
  });

  it("returns null for non-anonymous or missing-data votes", () => {
    expect(
      normalizeVote(["PublicVote", { address: "GVOTER1" }], "GPROPOSER"),
    ).toBeNull();
    expect(normalizeVote(["AnonymousVote", null], "GPROPOSER")).toBeNull();
    expect(normalizeVote(undefined, "GPROPOSER")).toBeNull();
  });

  it("applies proposer vs regular voter default weights and extracts nested address objects", () => {
    const proposerVote = normalizeVote(
      {
        tag: "AnonymousVote",
        values: [
          {
            address: { address: "GPROPOSER" },
            encrypted_votes: ["1", "0", "0"],
            encrypted_seeds: ["10", "0", "0"],
          },
        ],
      },
      "GPROPOSER",
    );

    expect(proposerVote).toEqual({
      address: "GPROPOSER",
      isProposer: true,
      weight: Number(Badge.Verified),
      encryptedVotes: ["1", "0", "0"],
      encryptedSeeds: ["10", "0", "0"],
    });

    const regularVote = normalizeVote(
      [
        "AnonymousVote",
        {
          address: "GMEMBER",
          weight: 5,
          encrypted_votes: ["0", "1", "0"],
          encrypted_seeds: ["0", "42", "0"],
        },
      ],
      "GPROPOSER",
    );

    expect(regularVote).toEqual({
      address: "GMEMBER",
      isProposer: false,
      weight: 5,
      encryptedVotes: ["0", "1", "0"],
      encryptedSeeds: ["0", "42", "0"],
    });

    const defaultWeightVote = normalizeVote(
      ["AnonymousVote", { address: "GDEFAULT" }],
      "GPROPOSER",
    );
    expect(defaultWeightVote?.weight).toBe(Number(Badge.Default));
  });
});

describe("decryptVoter stage unit", () => {
  it("decodes plain numeric default votes without calling decryptCiphertext", async () => {
    const decryptSpy = vi.fn();
    const resolveMaxWeight = vi.fn().mockResolvedValue(10);

    const vote: NormalizedAnonymousVote = {
      address: "GPROPOSER",
      isProposer: true,
      weight: 10,
      encryptedVotes: ["1", "0", "0"],
      encryptedSeeds: ["77", "0", "0"],
    };

    const decoded = await decryptVoter(vote, {
      privateKey: "unused",
      resolveMaxWeight,
      decryptCiphertext: decryptSpy,
    });

    expect(decryptSpy).not.toHaveBeenCalled();
    expect(resolveMaxWeight).not.toHaveBeenCalled();
    expect(decoded).toEqual({
      address: "GPROPOSER",
      vote: "approve",
      seed: 77,
      weight: 10,
      maxWeight: "N/A",
      outcomeWeights: [1, 0, 0],
      outcomeSeeds: [77, 0, 0],
    });
  });

  it("decrypts ciphertexts with an injected decryptor and resolves non-proposer maxWeight", async () => {
    const plaintextMap: Record<string, string> = {
      "ct-v0": "salt:0",
      "ct-s0": "salt:11",
      "ct-v1": "salt:1",
      "ct-s1": "salt:55",
      "ct-v2": "salt:0",
      "ct-s2": "salt:22",
    };

    const vote: NormalizedAnonymousVote = {
      address: "GMEMBER1",
      isProposer: false,
      weight: 3,
      encryptedVotes: ["ct-v0", "ct-v1", "ct-v2"],
      encryptedSeeds: ["ct-s0", "ct-s1", "ct-s2"],
    };

    const decoded = await decryptVoter(vote, {
      privateKey: "pk",
      resolveMaxWeight: async () => 7,
      decryptCiphertext: async (ct) => plaintextMap[ct]!,
    });

    expect(decoded).toEqual({
      address: "GMEMBER1",
      vote: "reject",
      seed: 55,
      weight: 3,
      maxWeight: 7,
      outcomeWeights: [0, 1, 0],
      outcomeSeeds: [11, 55, 22],
    });
  });

  it("falls back to Badge.Default when resolveMaxWeight throws or returns 0", async () => {
    const vote: NormalizedAnonymousVote = {
      address: "GMEMBER2",
      isProposer: false,
      weight: 2,
      encryptedVotes: ["0", "0", "1"],
      encryptedSeeds: ["0", "0", "9"],
    };

    const decoded = await decryptVoter(vote, {
      privateKey: "pk",
      resolveMaxWeight: async () => {
        throw new Error("rpc timeout");
      },
    });

    expect(decoded.maxWeight).toBe(Badge.Default);
    expect(decoded.vote).toBe("abstain");
    expect(decoded.seed).toBe(9);
  });

  it("propagates VoteCiphertextAuthError without swallowing", async () => {
    const vote: NormalizedAnonymousVote = {
      address: "GTAMPERED",
      isProposer: false,
      weight: 1,
      encryptedVotes: ["bad-envelope", "0", "0"],
      encryptedSeeds: ["1", "0", "0"],
    };

    await expect(
      decryptVoter(vote, {
        privateKey: "pk",
        decryptCiphertext: async () => {
          throw new VoteCiphertextAuthError("tampered ciphertext");
        },
      }),
    ).rejects.toThrow(VoteCiphertextAuthError);
  });
});

describe("accumulateTallies stage unit", () => {
  it("computes weighted BigInt tallies, seeds, voteCounts, and VoteStatus", () => {
    const decodedVotes: DecodedVote[] = [
      {
        address: "GA",
        vote: "approve",
        seed: 10,
        weight: 4,
        maxWeight: "N/A",
        outcomeWeights: [1, 0, 0],
        outcomeSeeds: [10, 2, 3],
      },
      {
        address: "GB",
        vote: "reject",
        seed: 20,
        weight: 5,
        maxWeight: 10,
        outcomeWeights: [0, 1, 0],
        outcomeSeeds: [1, 20, 4],
      },
      {
        address: "GC",
        vote: "abstain",
        seed: 30,
        weight: 2,
        maxWeight: 5,
        outcomeWeights: [0, 0, 1],
        outcomeSeeds: [5, 6, 30],
      },
    ];

    const result = accumulateTallies(decodedVotes);

    expect(result.tallies).toEqual([4n, 5n, 2n]);
    expect(result.seeds).toEqual([
      4n * 10n + 5n * 1n + 2n * 5n,
      4n * 2n + 5n * 20n + 2n * 6n,
      4n * 3n + 5n * 4n + 2n * 30n,
    ]);
    expect(result.voteCounts).toEqual([1, 1, 1]);
    expect(result.voteStatus).toEqual({
      approve: { voteType: VoteType.APPROVE, score: 4, voters: [] },
      reject: { voteType: VoteType.REJECT, score: 5, voters: [] },
      abstain: { voteType: VoteType.CANCEL, score: 2, voters: [] },
    });
    expect(result.decodedVotes).toBe(decodedVotes);
    expect(result.proofOk).toBeUndefined();
    expect(result.proofErrorMessage).toBeUndefined();
  });
});

describe("verifyProof stage unit", () => {
  const baseInput = {
    projectKey: deriveProjectKey("demo-project"),
    rawProposal: { id: 1 },
    tallies: [10n, 0n, 0n],
    seeds: [100n, 0n, 0n],
  };

  it("returns proofOk=true and null message when contract proof succeeds", async () => {
    const res = await verifyProof(baseInput, async () => ({ result: true }));
    expect(res).toEqual({ proofOk: true, proofErrorMessage: null });
  });

  it("returns mismatch message when contract proof returns false", async () => {
    const res = await verifyProof(baseInput, async () => ({ result: false }));
    expect(res).toEqual({
      proofOk: false,
      proofErrorMessage:
        "Proof verification failed (commitments do not match tallies/seeds).",
    });
  });

  it("maps thrown errors through parseContractError", async () => {
    const res = await verifyProof(baseInput, async () => {
      throw new Error("unexpected rpc failure");
    });
    expect(res.proofOk).toBe(false);
    expect(res.proofErrorMessage).toBe("unexpected rpc failure");
  });
});

describe("stage factories and composeStages", () => {
  it("composes arbitrary stages sequentially", async () => {
    const double: TallyPipelineStage<number, number> = {
      run: async (n) => n * 2,
    };
    const stringify: TallyPipelineStage<number, string> = {
      run: async (n) => `val:${n}`,
    };
    const combined = composeStages(double, stringify);
    await expect(combined.run(21)).resolves.toBe("val:42");
  });

  it("throws when decrypt stage receives zero anonymous votes", async () => {
    const normalizeStage = createNormalizeVotesStage();
    const decryptStage = createDecryptVotesStage();

    const normalized = await normalizeStage.run({
      projectKey: deriveProjectKey("empty-proj"),
      rawProposal: { proposer: "GP", vote_data: { votes: [] } },
      privateKey: "pk",
      verifyProof: false,
    });

    await expect(decryptStage.run(normalized)).rejects.toThrow(
      "Key file does not match any encrypted votes",
    );
  });

  it("verify-proof stage skips contract call when verifyProof=false", async () => {
    const getClient = vi.fn();
    const stage = createVerifyProofStage(getClient);
    const data = accumulateTallies([]);

    const out = await stage.run({
      projectKey: deriveProjectKey("proj"),
      rawProposal: {},
      privateKey: "pk",
      verifyProof: false,
      data,
    });

    expect(getClient).not.toHaveBeenCalled();
    expect(out).toBe(data);
    expect("proofOk" in out).toBe(false);
  });

  it("individual fetch/normalize/decrypt/accumulate stages work end-to-end without live client", async () => {
    const fakeClient: TansuTallyClient = {
      get_anonymous_voting_config: vi.fn(),
      get_proposal: vi.fn().mockResolvedValue({
        result: {
          proposer: "GPROPOSER",
          vote_data: {
            votes: [
              [
                "AnonymousVote",
                {
                  address: "GPROPOSER",
                  weight: 10,
                  encrypted_votes: ["1", "0", "0"],
                  encrypted_seeds: ["5", "0", "0"],
                },
              ],
            ],
          },
        },
      }),
      get_max_weight: vi.fn(),
      proof: vi.fn(),
    };

    const fetched = await createFetchProposalStage(async () => fakeClient).run({
      projectName: "alpha",
      proposalId: 7,
      privateKey: "pk",
    });
    const normalized = await createNormalizeVotesStage().run(fetched);
    const decrypted = await createDecryptVotesStage({
      getClient: async () => fakeClient,
    }).run(normalized);
    const accumulated = await createAccumulateTalliesStage().run(decrypted);

    expect(accumulated.data.tallies).toEqual([10n, 0n, 0n]);
    expect(accumulated.data.seeds).toEqual([50n, 0n, 0n]);
  });
});

describe("buildAnonymousTallyPipeline golden-output fixture test", () => {
  it("preserves exact AnonymousVotingData contract on a mixed captured proposal fixture", async () => {
    const rsa = await generateRSAKeyPair();
    const signer = await generateVoterSigningKeyPair();

    const voter1 = "GVOTER1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const voter2 = "GVOTER2BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    const proposer = "GPROPOSERCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

    // Voter 1: signed-envelope RSA-OAEP encrypted reject vote (weight 4, maxWeight 10)
    const v1Vote0 = await encryptAndSignVote(
      "123:0",
      rsa.publicKey,
      signer.privateKey,
      voter1,
    );
    const v1Seed0 = await encryptAndSignVote(
      "123:2",
      rsa.publicKey,
      signer.privateKey,
      voter1,
    );
    const v1Vote1 = await encryptAndSignVote(
      "123:1",
      rsa.publicKey,
      signer.privateKey,
      voter1,
    );
    const v1Seed1 = await encryptAndSignVote(
      "123:77",
      rsa.publicKey,
      signer.privateKey,
      voter1,
    );
    const v1Vote2 = await encryptAndSignVote(
      "123:0",
      rsa.publicKey,
      signer.privateKey,
      voter1,
    );
    const v1Seed2 = await encryptAndSignVote(
      "123:3",
      rsa.publicKey,
      signer.privateKey,
      voter1,
    );

    // Voter 2: legacy raw RSA-OAEP ciphertext approve vote (weight 6, maxWeight fails -> Badge.Default)
    const v2Vote0 = await encryptWithPublicKey("999:1", rsa.publicKey);
    const v2Seed0 = await encryptWithPublicKey("999:41", rsa.publicKey);
    const v2Vote1 = await encryptWithPublicKey("999:0", rsa.publicKey);
    const v2Seed1 = await encryptWithPublicKey("999:0", rsa.publicKey);
    const v2Vote2 = await encryptWithPublicKey("999:0", rsa.publicKey);
    const v2Seed2 = await encryptWithPublicKey("999:0", rsa.publicKey);

    const capturedProposal = {
      id: 42,
      proposer: { address: proposer },
      vote_data: {
        votes: [
          // Non-anonymous vote must be ignored
          ["PublicVote", { address: "GPUBLIC", vote_choice: "Approve" }],
          // Proposer plain-number default vote (tuple SDK shape)
          [
            "AnonymousVote",
            {
              address: proposer,
              weight: 10,
              encrypted_votes: ["1", "0", "0"],
              encrypted_seeds: ["12", "0", "0"],
            },
          ],
          // Voter 1 signed-envelope vote ({ tag, values } SDK shape)
          {
            tag: "AnonymousVote",
            values: [
              {
                address: { address: voter1 },
                weight: 4,
                encrypted_votes: [
                  packSignedCiphertext(
                    voter1,
                    signer.publicKey,
                    v1Vote0.signature,
                    v1Vote0.ciphertext,
                  ),
                  packSignedCiphertext(
                    voter1,
                    signer.publicKey,
                    v1Vote1.signature,
                    v1Vote1.ciphertext,
                  ),
                  packSignedCiphertext(
                    voter1,
                    signer.publicKey,
                    v1Vote2.signature,
                    v1Vote2.ciphertext,
                  ),
                ],
                encrypted_seeds: [
                  packSignedCiphertext(
                    voter1,
                    signer.publicKey,
                    v1Seed0.signature,
                    v1Seed0.ciphertext,
                  ),
                  packSignedCiphertext(
                    voter1,
                    signer.publicKey,
                    v1Seed1.signature,
                    v1Seed1.ciphertext,
                  ),
                  packSignedCiphertext(
                    voter1,
                    signer.publicKey,
                    v1Seed2.signature,
                    v1Seed2.ciphertext,
                  ),
                ],
              },
            ],
          },
          // Voter 2 legacy ciphertext vote ({ tag, data } SDK shape)
          {
            tag: "AnonymousVote",
            data: {
              address: voter2,
              weight: 6,
              encrypted_votes: [v2Vote0, v2Vote1, v2Vote2],
              encrypted_seeds: [v2Seed0, v2Seed1, v2Seed2],
            },
          },
        ],
      },
    };

    const proofMock = vi.fn().mockResolvedValue({ result: true });
    const fakeClient: TansuTallyClient = {
      get_anonymous_voting_config: vi.fn(),
      get_proposal: vi.fn().mockResolvedValue({ result: capturedProposal }),
      get_max_weight: vi.fn().mockImplementation(async ({ member_address }) => {
        if (member_address === voter1) return { result: 10 };
        throw new Error("transient lookup failure");
      }),
      proof: proofMock,
    };

    const pipeline = buildAnonymousTallyPipeline({
      getClient: async () => fakeClient,
    });

    const withoutProof = await pipeline.run({
      projectName: "tansu-dao",
      proposalId: 42,
      privateKey: rsa.privateKey,
    });

    const expectedGolden: AnonymousVotingData = {
      tallies: [16n, 4n, 0n], // approve: 10*1 + 6*1 = 16; reject: 4*1 = 4; abstain: 0
      seeds: [
        10n * 12n + 4n * 2n + 6n * 41n, // 120 + 8 + 246 = 374n
        4n * 77n, // 308n
        4n * 3n, // 12n
      ],
      voteCounts: [2, 1, 0],
      voteStatus: {
        approve: { voteType: VoteType.APPROVE, score: 16, voters: [] },
        reject: { voteType: VoteType.REJECT, score: 4, voters: [] },
        abstain: { voteType: VoteType.CANCEL, score: 0, voters: [] },
      },
      decodedVotes: [
        {
          address: proposer,
          vote: "approve",
          seed: 12,
          weight: 10,
          maxWeight: "N/A",
          outcomeWeights: [1, 0, 0],
          outcomeSeeds: [12, 0, 0],
        },
        {
          address: voter1,
          vote: "reject",
          seed: 77,
          weight: 4,
          maxWeight: 10,
          outcomeWeights: [0, 1, 0],
          outcomeSeeds: [2, 77, 3],
        },
        {
          address: voter2,
          vote: "approve",
          seed: 41,
          weight: 6,
          maxWeight: Badge.Default,
          outcomeWeights: [1, 0, 0],
          outcomeSeeds: [41, 0, 0],
        },
      ],
    };

    expect(withoutProof).toEqual(expectedGolden);
    expect("proofOk" in withoutProof).toBe(false);
    expect(proofMock).not.toHaveBeenCalled();

    const withProof = await pipeline.run({
      projectName: "tansu-dao",
      proposalId: 42,
      privateKey: rsa.privateKey,
      verifyProof: true,
    });

    expect(withProof).toEqual({
      ...expectedGolden,
      proofOk: true,
      proofErrorMessage: null,
    });
    expect(proofMock).toHaveBeenCalledTimes(1);
    expect(proofMock).toHaveBeenCalledWith({
      project_key: deriveProjectKey("tansu-dao"),
      proposal: capturedProposal,
      tallies: expectedGolden.tallies,
      seeds: expectedGolden.seeds,
    });
  });
});
