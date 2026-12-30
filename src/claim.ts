/**
 * NIP-C1 identity proof (the Zapstore "claim").
 *
 * The catalog only accepts a release whose APK certificate has an active
 * claim naming the publishing pubkey. The claim is a kind 30509 event signed
 * by that pubkey, carrying a signature made by the APK signing key over a
 * message that names the pubkey, the creation time and the expiry.
 *
 * The certificate signature is not computed here: it needs the APK signing
 * key, which lives in a PKCS#12 keystore and is handled outside the action.
 * The caller supplies the material and this module signs the event with the
 * Nostr identity and publishes it.
 */

import type { EventTemplate, VerifiedEvent } from "nostr-tools";
import type { Signer } from "./nostr/signer.ts";
import { createRelayPool, publishEventWithRetry, type RelayPool } from "./publish.ts";

/** The event kind NIP-C1 uses for an identity proof. */
export const KIND_IDENTITY_PROOF = 30509;

/**
 * The proof material.
 *
 * `certificateHash` is the lowercase hex SHA-256 of the DER encoded signing
 * certificate, `signature` is the base64 signature of the proof message made
 * by the private key of that same certificate.
 */
export interface ClaimMaterial {
  certificateHash: string;
  signature: string;
  createdAt: number;
  expiry: number;
}

/**
 * The message the certificate signs.
 *
 * The wording is part of the protocol: the catalog recomputes it from the
 * event's tags and checks the signature against the certificate in the APK.
 */
export function proofMessage(pubkeyHex: string, createdAt: number, expiry: number): string {
  return `Verifying at ${createdAt} until ${expiry} that I control the following Nostr public key: ${pubkeyHex}`;
}

/** Builds the unsigned event for a claim. */
export function buildClaimTemplate(material: ClaimMaterial): EventTemplate {
  return {
    kind: KIND_IDENTITY_PROOF,
    created_at: material.createdAt,
    tags: [
      ["d", material.certificateHash],
      ["signature", material.signature],
      ["expiry", String(material.expiry)],
    ],
    content: "",
  };
}

/** Validates the material before anything is signed or published. */
export function validateClaimMaterial(material: ClaimMaterial): void {
  if (!/^[0-9a-f]{64}$/.test(material.certificateHash)) {
    throw new Error(`the certificate hash is not a hex SHA-256: ${material.certificateHash}`);
  }
  if (!material.signature) throw new Error("the claim has no signature");
  if (!Number.isInteger(material.createdAt) || material.createdAt <= 0) {
    throw new Error(`the claim has no creation time: ${material.createdAt}`);
  }
  if (!Number.isInteger(material.expiry) || material.expiry <= material.createdAt) {
    throw new Error(`the claim expires at ${material.expiry}, which is not after ${material.createdAt}`);
  }
}

export interface PublishedClaim {
  event: VerifiedEvent;
}

export interface PublishClaimOptions {
  material: ClaimMaterial;
  signer: Signer;
  relays: string[];
  /** Overrides the relay pool. Only tests need this. */
  pool?: RelayPool;
  attempts?: number;
  retryDelayMs?: number;
  log: (message: string) => void;
}

/**
 * Signs the claim with the Nostr identity and publishes it.
 *
 * The claim is a replaceable event, so publishing a fresh one renews it: the
 * catalog reads the newest proof for the certificate. That is what keeps the
 * claim from expiring while releases keep coming.
 */
export async function publishClaim(options: PublishClaimOptions): Promise<PublishedClaim> {
  validateClaimMaterial(options.material);
  const pool = options.pool ?? createRelayPool();
  const event = await options.signer.signEvent(buildClaimTemplate(options.material));
  await publishEventWithRetry({
    pool,
    relays: options.relays,
    event,
    label: `publishing the claim for ${options.material.certificateHash}`,
    attempts: options.attempts,
    retryDelayMs: options.retryDelayMs,
    log: options.log,
  });
  options.log(
    `published the claim for certificate ${options.material.certificateHash} as event ${event.id} (valid until ${options.material.expiry})`,
  );
  return { event };
}
