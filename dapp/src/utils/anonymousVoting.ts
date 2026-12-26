// Utility helpers to handle Soroban Tansu anonymous voting flows
// Centralizes and deduplicates logic that was previously embedded in several UI components.
//
// All heavy lifting (fetching proposal, decrypting votes, computing tallies/seeds and optional proof)
// is done in this single module so UI components can remain lean.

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
import {
  defaultTansuClientProvider,
  type TansuClientProvider,
  type TansuContractClient,
} from "../contracts/tansuClientProvider";

// Helper to derive the project_key (32-byte buffer)
// re-export local helper for consistency
export { deriveProjectKey };
export type { TansuClientProvider, TansuContractClient };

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

export interface AnonymousVotingService {
  validateAnonymousKeyForProject(
    projectName: string,
    uploadedPublicKey?: string,
  ): Promise<void>;
  computeAnonymousVotingData(
    projectName: string,
    proposalId: number,
    privateKey: string,
    verifyProof?: boolean,
  ): Promise<AnonymousVotingData>;
}

// Regex helper reused across components
const isPlainNumber = (s: string | undefined) => !!s && /^\d+$/.test(s);

/**
 * Construct an anonymous-voting service bound to an injected
 * `TansuClientProvider`. Resolves the contract client through the provider
 * boundary instead of performing per-call dynamic imports.
 */
export function createAnonymousVotingService(
  clientProvider: TansuClientProvider,
): AnonymousVotingService {
  /**
   * Validate that an uploaded key-file (optionally containing a publicKey)
   * matches the project's anonymous voting configuration. Throws a helpful
   * error if the project's config is missing or the key mismatches.
   */
  async function validateAnonymousKeyForProject(
    projectName: string,
    uploadedPublicKey?: string,
  ): Promise<void> {
    const Tansu = await clientProvider.getClient();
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

  /**
   * Compute anonymous voting tallies (and optionally verify the commitment proof).
   *
   * The heuristic reproduced here was duplicated across several UI components.
   * Consolidating it provides a single source of truth and eases maintenance.
   */
  async function computeAnonymousVotingData(
    projectName: string,
    proposalId: number,
    privateKey: string,
    verifyProof = false,
  ): Promise<AnonymousVotingData> {
    const Tansu = await clientProvider.getClient();
    const project_key = deriveProjectKey(projectName);

    // Fetch proposal with votes
    const { result: rawProposal } = await Tansu.get_proposal({
      project_key,
      proposal_id: Number(proposalId),
    });
    const votes: any[] = rawProposal?.vote_data?.votes ?? [];

    // Extract proposer address (normalize to string for comparison)
    const proposerRaw = rawProposal?.proposer as unknown;
    const proposerAddr: string = (() => {
      if (typeof proposerRaw === "string") return proposerRaw;
      if (proposerRaw && typeof proposerRaw === "object") {
        const proposerObj = proposerRaw as { address?: string; value?: string };
        return proposerObj.address ?? proposerObj.value ?? "";
      }
      return "";
    })();

    // Normalize vote to { tag, data } (SDK may return [tag, data] or { tag, values: [data] })
    function getVoteTagAndData(vote: any): { tag: string; data: any } {
      if (!vote) return { tag: "", data: null };
      if (Array.isArray(vote) && vote.length >= 2)
        return { tag: String(vote[0]), data: vote[1] ?? null };
      return {
        tag: vote.tag ?? "",
        data: vote.values?.[0] ?? vote.data ?? null,
      };
    }

    // Decoded per-voter data; the weighted tallies/seeds are accumulated after
    // the loop by the shared kernel (utils/anonymousTally) so this client and the
    // differential harness exercise the exact same accumulation.
    const decodedPerVoter: DecodedVote[] = [];

    for (const vote of votes) {
      const { tag, data } = getVoteTagAndData(vote);
      if (tag !== "AnonymousVote" || !data) continue;

      const encryptedVotes: string[] =
        (data as { encrypted_votes?: string[] }).encrypted_votes ?? [];
      const encryptedSeeds: string[] =
        (data as { encrypted_seeds?: string[] }).encrypted_seeds ?? [];

      let voteChoiceIdx = -1;
      let selectedSeedRaw = 0;
      // Retrieve member address (may be Address object)
      const addrRaw = (data as { address?: string | { address?: string } })
        .address;
      const memberAddr: string =
        typeof addrRaw === "string"
          ? addrRaw
          : ((addrRaw && typeof addrRaw === "object" && "address" in addrRaw
              ? (addrRaw as { address?: string }).address
              : "") ?? "");

      let weight: number;
      let maxWeight: number | string;

      if (memberAddr === proposerAddr) {
        weight = Number((data as { weight?: number }).weight ?? Badge.Verified);
        maxWeight = "N/A";
      } else {
        // Normal voter – use weight from contract
        weight = Number((data as { weight?: number }).weight ?? Badge.Default);
        maxWeight = Badge.Default;
        try {
          const maxRes = await Tansu.get_max_weight({
            project_key,
            member_address: memberAddr,
          });
          if (maxRes && typeof maxRes === "object" && "result" in maxRes) {
            maxWeight = Number(maxRes.result) || Badge.Default;
          }
        } catch (_) {
          /* ignore – default Badge.Default */
        }
      }

      // Capture all outcome weights and seeds for this voter
      const outcomeWeights: [number, number, number] = [0, 0, 0];
      const outcomeSeeds: [number, number, number] = [0, 0, 0];

      // Process each choice
      for (let i = 0; i < 3; i++) {
        if (i >= encryptedVotes.length || i >= encryptedSeeds.length) continue;
        const vCipher = encryptedVotes[i];
        const sCipher = encryptedSeeds[i];
        if (!vCipher || !sCipher) continue;

        // Decrypt (or parse plain numbers for default votes). Decoding is shared
        // with the tally kernel via decodeAnonymousValue.
        // Signed envelopes are authenticated against memberAddr before decrypt.
        // Legacy raw ciphertexts remain supported for already-cast votes.
        // Signature failures throw VoteCiphertextAuthError (never swallowed).
        const vDec = decodeAnonymousValue(
          isPlainNumber(vCipher)
            ? vCipher
            : await verifyAndDecryptVote(vCipher, privateKey, memberAddr),
        );
        const sDec = decodeAnonymousValue(
          isPlainNumber(sCipher)
            ? sCipher
            : await verifyAndDecryptVote(sCipher, privateKey, memberAddr),
        );

        // Store all outcome weights and seeds
        outcomeWeights[i] = vDec;
        outcomeSeeds[i] = sDec;

        if (vDec > 0) voteChoiceIdx = i;
        if (vDec > 0) selectedSeedRaw = sDec; // capture per-voter unweighted seed for display
      }

      decodedPerVoter.push({
        address: memberAddr,
        vote:
          voteChoiceIdx === 0
            ? "approve"
            : voteChoiceIdx === 1
              ? "reject"
              : "abstain",
        // Show the voter's own seed (unweighted) to avoid confusion with
        // aggregated, weighted seed tallies used for on-chain proof
        seed: selectedSeedRaw,
        weight,
        maxWeight,
        outcomeWeights,
        outcomeSeeds,
      });
    }

    if (decodedPerVoter.length === 0) {
      throw new Error("Key file does not match any encrypted votes");
    }

    // Weighted scalar tally (BigInt, exact for u128) via the shared kernel.
    const {
      tallies: talliesArr,
      seeds: seedsArr,
      voteCounts,
    } = accumulateAnonymousTally(
      decodedPerVoter.map((v) => ({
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

    let proofOk: boolean | null = null;
    let proofErrorMessage: string | null = null;
    if (verifyProof) {
      try {
        const proofRes = await Tansu.proof({
          project_key,
          proposal: rawProposal,
          tallies: talliesArr,
          seeds: seedsArr,
        });
        proofOk = !!proofRes.result;
        if (!proofOk) {
          proofErrorMessage =
            "Proof verification failed (commitments do not match tallies/seeds).";
        }
      } catch (e: any) {
        proofOk = false;
        proofErrorMessage =
          parseContractError(e) ?? "Proof verification failed.";
      }
    }

    const result: AnonymousVotingData = {
      tallies: talliesArr,
      seeds: seedsArr,
      voteCounts,
      voteStatus,
      decodedVotes: decodedPerVoter,
    };

    if (verifyProof) {
      result.proofOk = proofOk;
      result.proofErrorMessage = proofErrorMessage;
    }

    return result;
  }

  return {
    validateAnonymousKeyForProject,
    computeAnonymousVotingData,
  };
}

const defaultAnonymousVotingService = createAnonymousVotingService(
  defaultTansuClientProvider,
);

/**
 * Validate that an uploaded key-file (optionally containing a publicKey)
 * matches the project's anonymous voting configuration.
 */
export function validateAnonymousKeyForProject(
  projectName: string,
  uploadedPublicKey?: string,
): Promise<void> {
  return defaultAnonymousVotingService.validateAnonymousKeyForProject(
    projectName,
    uploadedPublicKey,
  );
}

/**
 * Compute anonymous voting tallies (and optionally verify the commitment proof).
 */
export function computeAnonymousVotingData(
  projectName: string,
  proposalId: number,
  privateKey: string,
  verifyProof = false,
): Promise<AnonymousVotingData> {
  return defaultAnonymousVotingService.computeAnonymousVotingData(
    projectName,
    proposalId,
    privateKey,
    verifyProof,
  );
}
