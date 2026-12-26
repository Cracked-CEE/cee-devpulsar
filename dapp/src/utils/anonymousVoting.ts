// Utility helpers to handle Soroban Tansu anonymous voting flows
// Centralizes and deduplicates logic that was previously embedded in several UI components.
//
// The tally pipeline is decomposed into composable, independently testable stages:
//   fetch -> normalize -> decrypt -> accumulate -> (optional) verify-proof

import { deriveProjectKey } from "./projectKey";
import type { VoteStatus } from "types/proposal";
import { VoteType } from "types/proposal";
import { verifyAndDecryptVote } from "utils/crypto";
import { parseContractError } from "utils/contractErrors";
import {
  accumulateAnonymousTally,
  decodeAnonymousValue,
} from "utils/anonymousTally";
import { Badge } from "../../packages/tansu/dist";

// Lazy-loaded imports to avoid circular dependency issues in Astro/SSR
async function getTansu(): Promise<TansuTallyClient> {
  const mod = await import("../contracts/soroban_tansu");
  return mod.default as unknown as TansuTallyClient;
}

// Helper to derive the project_key (32-byte buffer)
// re-export local helper for consistency
export { deriveProjectKey };

/**
 * Validate that an uploaded key-file (optionally containing a publicKey)
 * matches the project's anonymous voting configuration. Throws a helpful
 * error if the project's config is missing or the key mismatches.
 */
export async function validateAnonymousKeyForProject(
  projectName: string,
  uploadedPublicKey?: string,
): Promise<void> {
  const Tansu = await getTansu();
  const project_key = deriveProjectKey(projectName);
  try {
    const { result: cfg } = await Tansu.get_anonymous_voting_config({
      project_key,
    });
    if (uploadedPublicKey && uploadedPublicKey !== cfg.public_key) {
      throw new Error(
        "Key file does not match this project's anonymous voting key",
      );
    }
  } catch (e: any) {
    if (e?.message?.includes("NoAnonymousVotingConfig")) {
      throw new Error("Anonymous voting is not configured for this project", {
        cause: e,
      });
    }
    // Swallow transient/network errors here so callers can proceed to decryption
  }
}

export interface DecodedVote {
  address: string;
  vote: "approve" | "reject" | "abstain";
  seed: number;
  weight: number;
  maxWeight: number | string;
  // All outcome weights and seeds (for detecting problematic votes)
  outcomeWeights: [number, number, number]; // [approve, reject, abstain]
  outcomeSeeds: [number, number, number]; // [approve, reject, abstain]
}

export interface AnonymousVotingData {
  tallies: bigint[]; // length 3: approve/reject/abstain – weighted
  seeds: bigint[]; // length 3 – sum of seeds per choice
  voteCounts: number[]; // length 3 – un-weighted counts (needed for proof)
  voteStatus: VoteStatus;
  decodedVotes: DecodedVote[];
  proofOk?: boolean | null; // undefined if verifyProof == false
  proofErrorMessage?: string | null; // contract error when proof fails
}

export interface TallyPipelineStage<In, Out> {
  run(input: In): Promise<Out>;
}

export interface TansuTallyClient {
  get_anonymous_voting_config(args: {
    project_key: Buffer;
  }): Promise<{ result: { public_key?: string } }>;
  get_proposal(args: {
    project_key: Buffer;
    proposal_id: number;
  }): Promise<{ result: any }>;
  get_max_weight(args: {
    project_key: Buffer;
    member_address: string;
  }): Promise<{ result: any }>;
  proof(args: {
    project_key: Buffer;
    proposal: any;
    tallies: bigint[];
    seeds: bigint[];
  }): Promise<{ result: any }>;
}

export interface AnonymousTallyPipelineInput {
  projectName: string;
  proposalId: number;
  privateKey: string;
  verifyProof?: boolean;
}

export interface FetchedProposalContext {
  projectKey: Buffer;
  rawProposal: any;
  privateKey: string;
  verifyProof: boolean;
}

export interface NormalizedAnonymousVote {
  address: string;
  isProposer: boolean;
  weight: number;
  encryptedVotes: string[];
  encryptedSeeds: string[];
}

export interface NormalizedVotesContext extends FetchedProposalContext {
  proposerAddr: string;
  normalizedVotes: NormalizedAnonymousVote[];
}

export interface DecryptedVotesContext extends FetchedProposalContext {
  decodedVotes: DecodedVote[];
}

export interface AccumulatedTallyContext extends FetchedProposalContext {
  data: AnonymousVotingData;
}

export type CiphertextDecryptor = (
  ciphertext: string,
  privateKey: string,
  voterAddress: string,
) => Promise<string>;

export interface DecryptVoterOptions {
  privateKey: string;
  resolveMaxWeight?: (memberAddress: string) => Promise<number | undefined>;
  decryptCiphertext?: CiphertextDecryptor;
}

export interface VerifyProofInput {
  projectKey: Buffer;
  rawProposal: any;
  tallies: bigint[];
  seeds: bigint[];
}

export interface ProofVerificationResult {
  proofOk: boolean;
  proofErrorMessage: string | null;
}

export interface AnonymousTallyPipelineDeps {
  getClient?: () => Promise<TansuTallyClient>;
  decryptCiphertext?: CiphertextDecryptor;
}

// Regex helper reused across components
const isPlainNumber = (s: string | undefined) => !!s && /^\d+$/.test(s);

/**
 * Compose two sequential pipeline stages into a single stage.
 */
export function composeStages<A, B, C>(
  first: TallyPipelineStage<A, B>,
  second: TallyPipelineStage<B, C>,
): TallyPipelineStage<A, C> {
  return {
    async run(input: A): Promise<C> {
      const intermediate = await first.run(input);
      return second.run(intermediate);
    },
  };
}

/**
 * Extract the proposer address string from raw SDK proposal shapes.
 */
export function extractProposerAddress(proposerRaw: unknown): string {
  if (typeof proposerRaw === "string") return proposerRaw;
  if (proposerRaw && typeof proposerRaw === "object") {
    const proposerObj = proposerRaw as { address?: string; value?: string };
    return proposerObj.address ?? proposerObj.value ?? "";
  }
  return "";
}

/**
 * Normalize an SDK vote entry to `{ tag, data }`.
 * SDK may return `[tag, data]` tuples or `{ tag, values: [data] }` / `{ tag, data }` objects.
 */
export function getVoteTagAndData(vote: any): { tag: string; data: any } {
  if (!vote) return { tag: "", data: null };
  if (Array.isArray(vote) && vote.length >= 2) {
    return { tag: String(vote[0]), data: vote[1] ?? null };
  }
  return {
    tag: vote.tag ?? "",
    data: vote.values?.[0] ?? vote.data ?? null,
  };
}

/**
 * Normalize a raw SDK vote entry into a canonical `NormalizedAnonymousVote`,
 * or return `null` for non-anonymous / malformed entries.
 */
export function normalizeVote(
  vote: unknown,
  proposerAddr: string,
): NormalizedAnonymousVote | null {
  const { tag, data } = getVoteTagAndData(vote);
  if (tag !== "AnonymousVote" || !data) return null;

  const voteData = data as {
    encrypted_votes?: string[];
    encrypted_seeds?: string[];
    address?: string | { address?: string };
    weight?: number;
  };

  const addrRaw = voteData.address;
  const memberAddr: string =
    typeof addrRaw === "string"
      ? addrRaw
      : ((addrRaw && typeof addrRaw === "object" && "address" in addrRaw
          ? (addrRaw as { address?: string }).address
          : "") ?? "");

  const isProposer = memberAddr === proposerAddr;
  const weight = isProposer
    ? Number(voteData.weight ?? Badge.Verified)
    : Number(voteData.weight ?? Badge.Default);

  return {
    address: memberAddr,
    isProposer,
    weight,
    encryptedVotes: voteData.encrypted_votes ?? [],
    encryptedSeeds: voteData.encrypted_seeds ?? [],
  };
}

/**
 * Decrypt a single normalized anonymous vote into a `DecodedVote`.
 * Signature authentication failures (`VoteCiphertextAuthError`) propagate untouched.
 */
export async function decryptVoter(
  vote: NormalizedAnonymousVote,
  options: DecryptVoterOptions,
): Promise<DecodedVote> {
  const {
    privateKey,
    resolveMaxWeight,
    decryptCiphertext = verifyAndDecryptVote,
  } = options;

  let maxWeight: number | string;
  if (vote.isProposer) {
    maxWeight = "N/A";
  } else {
    maxWeight = Badge.Default;
    if (resolveMaxWeight) {
      try {
        const resolved = await resolveMaxWeight(vote.address);
        if (resolved !== undefined) {
          maxWeight = Number(resolved) || Badge.Default;
        }
      } catch (_) {
        /* ignore – default Badge.Default */
      }
    }
  }

  let voteChoiceIdx = -1;
  let selectedSeedRaw = 0;
  const outcomeWeights: [number, number, number] = [0, 0, 0];
  const outcomeSeeds: [number, number, number] = [0, 0, 0];

  for (let i = 0; i < 3; i++) {
    if (i >= vote.encryptedVotes.length || i >= vote.encryptedSeeds.length) {
      continue;
    }
    const vCipher = vote.encryptedVotes[i];
    const sCipher = vote.encryptedSeeds[i];
    if (!vCipher || !sCipher) continue;

    // Decrypt (or parse plain numbers for default votes). Decoding is shared
    // with the tally kernel via decodeAnonymousValue.
    // Signed envelopes are authenticated against memberAddr before decrypt.
    // Legacy raw ciphertexts remain supported for already-cast votes.
    // Signature failures throw VoteCiphertextAuthError (never swallowed).
    const vDec = decodeAnonymousValue(
      isPlainNumber(vCipher)
        ? vCipher
        : await decryptCiphertext(vCipher, privateKey, vote.address),
    );
    const sDec = decodeAnonymousValue(
      isPlainNumber(sCipher)
        ? sCipher
        : await decryptCiphertext(sCipher, privateKey, vote.address),
    );

    outcomeWeights[i] = vDec;
    outcomeSeeds[i] = sDec;

    if (vDec > 0) {
      voteChoiceIdx = i;
      // capture per-voter unweighted seed for display
      selectedSeedRaw = sDec;
    }
  }

  return {
    address: vote.address,
    vote:
      voteChoiceIdx === 0
        ? "approve"
        : voteChoiceIdx === 1
          ? "reject"
          : "abstain",
    // Show the voter's own seed (unweighted) to avoid confusion with
    // aggregated, weighted seed tallies used for on-chain proof
    seed: selectedSeedRaw,
    weight: vote.weight,
    maxWeight,
    outcomeWeights,
    outcomeSeeds,
  };
}

/**
 * Pure accumulation stage: computes weighted BigInt tallies/seeds via the
 * shared tally kernel and builds the UI `VoteStatus` summary.
 */
export function accumulateTallies(
  decodedVotes: DecodedVote[],
): AnonymousVotingData {
  const {
    tallies: talliesArr,
    seeds: seedsArr,
    voteCounts,
  } = accumulateAnonymousTally(
    decodedVotes.map((v) => ({
      weight: v.weight,
      voteValues: v.outcomeWeights,
      seedValues: v.outcomeSeeds,
    })),
  );

  // Build VoteStatus object used by UI components (Number for display only)
  const voteStatus: VoteStatus = {
    approve: {
      voteType: VoteType.APPROVE,
      score: Number(talliesArr[0]),
      voters: [],
    },
    reject: {
      voteType: VoteType.REJECT,
      score: Number(talliesArr[1]),
      voters: [],
    },
    abstain: {
      voteType: VoteType.CANCEL,
      score: Number(talliesArr[2]),
      voters: [],
    },
  };

  return {
    tallies: talliesArr,
    seeds: seedsArr,
    voteCounts,
    voteStatus,
    decodedVotes,
  };
}

/**
 * Verify commitment proof against the Tansu contract (or injected verifier).
 */
export async function verifyProof(
  input: VerifyProofInput,
  verifyWithContract: (args: {
    project_key: Buffer;
    proposal: any;
    tallies: bigint[];
    seeds: bigint[];
  }) => Promise<{ result: unknown }>,
): Promise<ProofVerificationResult> {
  try {
    const proofRes = await verifyWithContract({
      project_key: input.projectKey,
      proposal: input.rawProposal,
      tallies: input.tallies,
      seeds: input.seeds,
    });
    const proofOk = !!proofRes.result;
    return {
      proofOk,
      proofErrorMessage: proofOk
        ? null
        : "Proof verification failed (commitments do not match tallies/seeds).",
    };
  } catch (e: any) {
    return {
      proofOk: false,
      proofErrorMessage: parseContractError(e) ?? "Proof verification failed.",
    };
  }
}

export function createFetchProposalStage(
  getClient: () => Promise<TansuTallyClient> = getTansu,
): TallyPipelineStage<AnonymousTallyPipelineInput, FetchedProposalContext> {
  return {
    async run(
      input: AnonymousTallyPipelineInput,
    ): Promise<FetchedProposalContext> {
      const client = await getClient();
      const projectKey = deriveProjectKey(input.projectName);
      const { result: rawProposal } = await client.get_proposal({
        project_key: projectKey,
        proposal_id: Number(input.proposalId),
      });
      return {
        projectKey,
        rawProposal,
        privateKey: input.privateKey,
        verifyProof: Boolean(input.verifyProof),
      };
    },
  };
}

export function createNormalizeVotesStage(): TallyPipelineStage<
  FetchedProposalContext,
  NormalizedVotesContext
> {
  return {
    async run(ctx: FetchedProposalContext): Promise<NormalizedVotesContext> {
      const votes: unknown[] = ctx.rawProposal?.vote_data?.votes ?? [];
      const proposerAddr = extractProposerAddress(ctx.rawProposal?.proposer);
      const normalizedVotes: NormalizedAnonymousVote[] = [];

      for (const vote of votes) {
        const normalized = normalizeVote(vote, proposerAddr);
        if (normalized) {
          normalizedVotes.push(normalized);
        }
      }

      return {
        ...ctx,
        proposerAddr,
        normalizedVotes,
      };
    },
  };
}

export function createDecryptVotesStage(
  deps: AnonymousTallyPipelineDeps = {},
): TallyPipelineStage<NormalizedVotesContext, DecryptedVotesContext> {
  const getClient = deps.getClient ?? getTansu;
  return {
    async run(ctx: NormalizedVotesContext): Promise<DecryptedVotesContext> {
      let clientPromise: Promise<TansuTallyClient> | null = null;
      const resolveMaxWeight = async (
        memberAddress: string,
      ): Promise<number | undefined> => {
        clientPromise ??= getClient();
        const client = await clientPromise;
        const maxRes = await client.get_max_weight({
          project_key: ctx.projectKey,
          member_address: memberAddress,
        });
        if (maxRes && typeof maxRes === "object" && "result" in maxRes) {
          return Number(maxRes.result);
        }
        return undefined;
      };

      const decodedVotes: DecodedVote[] = [];
      for (const vote of ctx.normalizedVotes) {
        const decryptOptions: DecryptVoterOptions = {
          privateKey: ctx.privateKey,
          resolveMaxWeight,
          ...(deps.decryptCiphertext
            ? { decryptCiphertext: deps.decryptCiphertext }
            : {}),
        };
        const decoded = await decryptVoter(vote, decryptOptions);
        decodedVotes.push(decoded);
      }

      if (decodedVotes.length === 0) {
        throw new Error("Key file does not match any encrypted votes");
      }

      return {
        projectKey: ctx.projectKey,
        rawProposal: ctx.rawProposal,
        privateKey: ctx.privateKey,
        verifyProof: ctx.verifyProof,
        decodedVotes,
      };
    },
  };
}

export function createAccumulateTalliesStage(): TallyPipelineStage<
  DecryptedVotesContext,
  AccumulatedTallyContext
> {
  return {
    async run(ctx: DecryptedVotesContext): Promise<AccumulatedTallyContext> {
      const data = accumulateTallies(ctx.decodedVotes);
      return {
        projectKey: ctx.projectKey,
        rawProposal: ctx.rawProposal,
        privateKey: ctx.privateKey,
        verifyProof: ctx.verifyProof,
        data,
      };
    },
  };
}

export function createVerifyProofStage(
  getClient: () => Promise<TansuTallyClient> = getTansu,
): TallyPipelineStage<AccumulatedTallyContext, AnonymousVotingData> {
  return {
    async run(ctx: AccumulatedTallyContext): Promise<AnonymousVotingData> {
      if (!ctx.verifyProof) {
        return ctx.data;
      }

      const client = await getClient();
      const { proofOk, proofErrorMessage } = await verifyProof(
        {
          projectKey: ctx.projectKey,
          rawProposal: ctx.rawProposal,
          tallies: ctx.data.tallies,
          seeds: ctx.data.seeds,
        },
        (args) => client.proof(args),
      );

      return {
        ...ctx.data,
        proofOk,
        proofErrorMessage,
      };
    },
  };
}

/**
 * Build the composed anonymous-vote tally pipeline:
 *   fetch -> normalize -> decrypt -> accumulate -> (optional) verify-proof
 */
export function buildAnonymousTallyPipeline(
  deps: AnonymousTallyPipelineDeps = {},
): TallyPipelineStage<AnonymousTallyPipelineInput, AnonymousVotingData> {
  const fetchStage = createFetchProposalStage(deps.getClient);
  const normalizeStage = createNormalizeVotesStage();
  const decryptStage = createDecryptVotesStage(deps);
  const accumulateStage = createAccumulateTalliesStage();
  const verifyProofStage = createVerifyProofStage(deps.getClient);

  return composeStages(
    composeStages(
      composeStages(composeStages(fetchStage, normalizeStage), decryptStage),
      accumulateStage,
    ),
    verifyProofStage,
  );
}

/**
 * Compute anonymous voting tallies (and optionally verify the commitment proof).
 *
 * Delegates to `buildAnonymousTallyPipeline` while preserving the exact public
 * API and `AnonymousVotingData` output contract consumed by UI components.
 */
export async function computeAnonymousVotingData(
  projectName: string,
  proposalId: number,
  privateKey: string,
  verifyProofFlag = false,
): Promise<AnonymousVotingData> {
  const pipeline = buildAnonymousTallyPipeline();
  return pipeline.run({
    projectName,
    proposalId,
    privateKey,
    verifyProof: verifyProofFlag,
  });
}
