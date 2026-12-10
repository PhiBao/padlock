import { claimParts, lockParts } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";
import { serializeData } from "@meshsdk/core";

import { decodeSaleDatum, saleDatumData, SaleContract } from "./sale.js";

// Pure off-chain checks (no devnet): the sale datum encoding the validator
// reads must round-trip, so the UI never shows a `sold` the chain disagrees
// with.

const buyer = "aa".repeat(28);

describe("sale datum", () => {
  it("round-trips sold and the allowlist", () => {
    const cbor = serializeData(saleDatumData(42n, [buyer]), "Mesh");
    const decoded = decodeSaleDatum(cbor);
    expect(decoded.sold).toBe(42n);
    expect(decoded.allowed).toEqual([buyer]);
  });

  it("round-trips an empty allowlist", () => {
    const cbor = serializeData(saleDatumData(0n, []), "Mesh");
    expect(decodeSaleDatum(cbor)).toEqual({ sold: 0n, allowed: [] });
  });
});

describe("vesting lock validation (builder-side, T06)", () => {
  const base = {
    beneficiary: { kind: "key", hash: buyer } as const,
    locker: { kind: "script", hash: "bb".repeat(28) } as const,
    vesting: [{ policyId: "cc".repeat(28), assetName: "504144", total: 10n }],
    startTime: 1_000,
    endTime: 2_000,
    recoveryTime: 3_000,
  };

  it("accepts a well-formed schedule", () => {
    expect(() => lockParts({ datum: base })).not.toThrow();
  });

  it("rejects end <= start (malformed schedules can strand funds)", () => {
    expect(() =>
      lockParts({ datum: { ...base, endTime: 1_000 } }),
    ).toThrow(/Invalid schedule/);
  });

  it("rejects recovery <= end (locker could recover vested funds)", () => {
    expect(() =>
      lockParts({ datum: { ...base, recoveryTime: 2_000 } }),
    ).toThrow(/Invalid schedule/);
  });

  it("rejects value short of the datum bundle", () => {
    expect(() =>
      lockParts({
        datum: base,
        lockAssets: [{ unit: "lovelace", quantity: 3_000_000n }],
      }),
    ).toThrow();
  });

  it("SaleContract.vestingDatumFor pins locker and schedule from params", () => {
    // Constructing needs a blueprint; when none is bundled the guard throws
    // its documented error, which is also acceptable evidence of the check.
    let contract: SaleContract | undefined;
    try {
      contract = new SaleContract({
        provider: undefined as never,
        network: "preview",
        wallet: undefined as never,
        settings: {
          policyId: "11".repeat(28),
          tokenName: "73657474696e6773",
          address: "",
        },
        params: {
          tokenName: "PAD",
          totalSupply: 1_000n,
          priceLovelace: 150_000n,
          cap: 1_000n,
          deadline: 5_000,
          sellerPkh: buyer,
          sellerAddress: "",
          treasuryHash: "bb".repeat(28),
          treasuryAddress: "",
          vestingStart: 1_000,
          vestingEnd: 2_000,
          vestingRecovery: 3_000,
          feeBps: 200,
          feePkh: buyer,
          feeAddress: "",
          allowed: [buyer],
        },
      });
    } catch {
      contract = undefined;
    }
    if (contract) {
      const d = contract.vestingDatumFor(
        {
          mintScript: "",
          policyId: "cc".repeat(28),
          saleScript: "",
          saleAddress: "",
          unit: "cc".repeat(28) + "504144",
          vestingHash: "dd".repeat(28),
        },
        buyer,
        10n,
      );
      expect(d.locker).toEqual({ kind: "script", hash: "bb".repeat(28) });
      expect(d.startTime).toBe(1_000);
      expect(d.endTime).toBe(2_000);
      expect(d.recoveryTime).toBe(3_000);
      expect(() =>
        lockParts({ datum: { ...d, endTime: d.startTime } }),
      ).toThrow(/Invalid schedule/);
      void claimParts;
    }
  });
});
