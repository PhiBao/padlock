import {
  daoSettingsToData,
  proposalDatumToData,
  settingsDatumToData,
  stakePositionDatumToData,
} from "@contracts-library/meshjs";
import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  decodeProposalDatum,
  decodeSettingsDatum,
  decodeStakeDatum,
} from "./dao.js";

// Pure decoder checks: the UI must never display governance state the chain
// disagrees with, so encodings produced by the library builders must decode
// back to the same structured values.

const key = "aa".repeat(28);
const scriptHash = "bb".repeat(28);

function fieldsOf(data: unknown): unknown[] {
  return (data as { fields?: unknown[] }).fields ?? [];
}

describe("governance datum decoders", () => {
  it("round-trips a stake position with a lock", () => {
    const cbor = serializeData(
      stakePositionDatumToData({
        owner: { kind: "key", hash: key },
        delegatee: null,
        locks: [
          { proposalId: "cc".repeat(32), unlockTime: 123_000, stake: 200n },
        ],
      }),
      "Mesh",
    );
    const d = decodeStakeDatum(cbor);
    expect(d.owner).toEqual({ kind: "key", hash: key });
    expect(d.delegatee).toBeNull();
    expect(d.locks).toEqual([
      { proposalId: "cc".repeat(32), unlockTime: 123_000, stake: 200n },
    ]);
  });

  it("round-trips a draft proposal", () => {
    const cbor = serializeData(
      proposalDatumToData({
        thresholds: {
          create: 1n,
          cosign: 2n,
          accept: 3n,
          vote: 4n,
          execute: 5n,
        },
        timingConfig: {
          draftLength: 10_000,
          votingLength: 20_000,
          tallyLength: 30_000,
        },
        startTime: 999_000,
        status: { kind: "Draft", cosigningStake: 200n },
        results: [scriptHash],
      }),
      "Mesh",
    );
    const d = decodeProposalDatum(cbor);
    expect(d.thresholds.create).toBe(1n);
    expect(d.thresholds.execute).toBe(5n);
    expect(d.timingConfig.votingLength).toBe(20_000);
    expect(d.startTime).toBe(999_000);
    expect(d.status).toEqual({ kind: "Draft", cosigningStake: 200n });
    expect(d.results).toEqual([scriptHash]);
  });

  it("round-trips a tally proposal with votes", () => {
    const cbor = serializeData(
      proposalDatumToData({
        thresholds: {
          create: 1n,
          cosign: 2n,
          accept: 3n,
          vote: 4n,
          execute: 5n,
        },
        timingConfig: {
          draftLength: 10_000,
          votingLength: 20_000,
          tallyLength: 30_000,
        },
        startTime: 999_000,
        status: { kind: "Tally", votes: [200n, 0n] },
        results: [scriptHash],
      }),
      "Mesh",
    );
    const d = decodeProposalDatum(cbor);
    expect(d.status).toEqual({ kind: "Tally", votes: [200n, 0n] });
  });

  it("round-trips DAO settings through the settings datum", () => {
    const current = daoSettingsToData({
      thresholds: {
        create: 1n,
        cosign: 2n,
        accept: 3n,
        vote: 4n,
        execute: 5n,
      },
      timings: { draftLength: 1_000, votingLength: 2_000, tallyLength: 3_000 },
      stakeValidator: "11".repeat(28),
      proposalValidator: "22".repeat(28),
      voteValidator: "33".repeat(28),
    });
    const cbor = serializeData(
      settingsDatumToData({ current, next: null, nextApply: null }),
      "Mesh",
    );
    const d = decodeSettingsDatum(cbor);
    expect(d.next).toBeNull();
    expect(d.nextApply).toBeNull();
    // DaoSettings = Constr0 [thresholds, timings, stake, proposal, vote]
    expect(fieldsOf(d.current)).toHaveLength(5);
  });
});
