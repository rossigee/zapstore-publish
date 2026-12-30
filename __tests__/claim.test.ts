import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildClaimTemplate,
  publishClaim,
  proofMessage,
  validateClaimMaterial,
  type ClaimMaterial,
} from "../src/claim.ts";
import { createLocalSigner } from "../src/nostr/signer.ts";

const material: ClaimMaterial = {
  certificateHash: "4932517eaf4a0dc3191dd261301edb3ba786b08725fbcd4148011c281daa2533",
  signature: "c2lnbmF0dXJl",
  createdAt: 1798637765,
  expiry: 1861709765,
};

describe("the claim template", () => {
  it("carries the certificate, the signature and the expiry", () => {
    const template = buildClaimTemplate(material);
    assert.equal(template.kind, 30509);
    assert.equal(template.created_at, material.createdAt);
    assert.equal(template.content, "");
    assert.deepEqual(template.tags, [
      ["d", material.certificateHash],
      ["signature", material.signature],
      ["expiry", String(material.expiry)],
    ]);
  });

  it("names the pubkey, the creation time and the expiry in the proof message", () => {
    const pubkey = "e3c6d9d514d74afe40ffbb93e659cb34d1c9a8bd1e84f60faae4525aa61423c9";
    assert.equal(
      proofMessage(pubkey, material.createdAt, material.expiry),
      `Verifying at ${material.createdAt} until ${material.expiry} that I control the following Nostr public key: ${pubkey}`,
    );
  });
});

describe("validating the claim material", () => {
  it("accepts a well formed claim", () => {
    assert.doesNotThrow(() => validateClaimMaterial(material));
  });

  it("rejects a certificate hash that is not a hex SHA-256", () => {
    assert.throws(
      () => validateClaimMaterial({ ...material, certificateHash: "not-a-hash" }),
      /not a hex SHA-256/,
    );
  });

  it("rejects a claim that expires before it was created", () => {
    assert.throws(
      () => validateClaimMaterial({ ...material, expiry: material.createdAt - 1 }),
      /not after/,
    );
  });

  it("rejects a claim without a signature", () => {
    assert.throws(() => validateClaimMaterial({ ...material, signature: "" }), /no signature/);
  });
});

describe("publishing a claim", () => {
  it("signs the claim with the Nostr identity and publishes it", async () => {
    const published: number[] = [];
    const messages: string[] = [];
    const signer = createLocalSigner(new Uint8Array(32).fill(9));

    const result = await publishClaim({
      material,
      signer,
      relays: ["wss://relay.example"],
      pool: {
        publish(relays: string[], event: { kind: number }) {
          published.push(event.kind);
          return relays.map(() => Promise.resolve("ok"));
        },
        close() {},
      },
      log: (message) => messages.push(message),
    });

    assert.deepEqual(published, [30509]);
    assert.equal(result.event.kind, 30509);
    assert.equal(result.event.pubkey, signer.publicKey);
    assert.ok(
      messages.some((message) => /published the claim for certificate/.test(message)),
      "the publish was not reported",
    );
  });

  it("refuses to publish a claim that is not well formed", async () => {
    await assert.rejects(
      () =>
        publishClaim({
          material: { ...material, signature: "" },
          signer: createLocalSigner(new Uint8Array(32).fill(9)),
          relays: ["wss://relay.example"],
          pool: { publish: () => [Promise.resolve("ok")], close() {} },
          log: () => {},
        }),
      /no signature/,
    );
  });
});
