/**
 * Publishing orchestration: resolve the APK, read its identity, upload media,
 * build the NIP-82 events, sign them and publish them.
 *
 * Kept separate from the GitHub Actions entry point so the whole flow can be
 * driven directly, including against a local relay, without a workflow.
 */

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { unzipSync } from "fflate";
import { SimplePool, nip19, type EventTemplate, type VerifiedEvent } from "nostr-tools";

import { readManifest } from "./apk/manifest.ts";
import { signingCertificateSha256 } from "./apk/signing-block.ts";
import { contentTypeForPath, sha256Hex, uploadBlob } from "./blossom.ts";
import { beginTeardown } from "./unhandled.ts";
import { extractReleaseNotes, type ListingConfig } from "./config.ts";
import {
  buildSoftwareAppEvent,
  buildSoftwareAssetEvent,
  buildSoftwareReleaseEvent,
  platformsForArchitectures,
} from "./nostr/events.ts";
import type { Signer } from "./nostr/signer.ts";
import { resolveApk, type ResolvedApk } from "./source.ts";

export class PublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishError";
  }
}

/** Reads the native ABIs an APK ships, which decides its platform tags. */
function nativeArchitectures(apk: Buffer): string[] {
  const abis = new Set<string>();
  for (const name of Object.keys(unzipSync(apk, { filter: (entry) => entry.name.includes(".so") }))) {
    const match = /(?:^|\/)lib\/([^/]+)\//.exec(name);
    if (match?.[1]) abis.add(match[1]);
  }
  return [...abis];
}

export interface ApkIdentity {
  manifest: ReturnType<typeof readManifest>;
  certificateSha256: string;
  certificateScheme: string;
  platforms: string[];
}

/** Reads the package identity, signing certificate and platform tags from an APK. */
export function inspectApk(apk: Buffer): ApkIdentity {
  const manifest = readManifest(apk);
  const certificate = signingCertificateSha256(apk);
  return {
    manifest,
    certificateSha256: certificate.sha256,
    certificateScheme: certificate.scheme,
    platforms: platformsForArchitectures(nativeArchitectures(apk)),
  };
}

export interface PublishOptions {
  config: ListingConfig;
  /**
   * Required to publish. Omitted in check mode, which resolves and validates the
   * APK without any credential, so a repository can validate its listing config
   * before it has a Nostr identity.
   */
  signer?: Signer;
  /** Explicit APK path or URL, overriding the config and the release lookup. */
  apk?: string;
  relays: string[];
  blossomUrl?: string;
  channel?: string;
  /** Resolve and validate everything, then stop without publishing. */
  check?: boolean;
  /**
   * Build and sign every event but publish nothing.
   *
   * Proves the whole credential path end to end, including that the key is
   * accepted and the signatures verify, without writing to a shared relay. Used
   * to validate a secret before trusting it with a real publish.
   */
  signOnly?: boolean;
  githubToken?: string;
  log?: (message: string) => void;
  /**
   * Overrides the relay pool. Injected rather than constructed inline so the
   * publishing path can be tested without a live relay, which is where the
   * behaviour that matters lives: `SimplePool.publish` returns one promise per
   * relay, and nothing else in this file is worth a network.
   */
  pool?: RelayPool;
  /** Overrides how many times a publish is attempted. */
  publishAttempts?: number;
  /** Overrides the wait between publish attempts, in milliseconds. */
  publishRetryDelayMs?: number;
}

/**
 * The subset of nostr-tools' SimplePool that publishing depends on.
 *
 * `publish` is declared to return an *array* of promises, one per relay, and
 * the implementation really does return `relays.map(async …)`. Awaiting that
 * array directly awaits nothing.
 */
export interface RelayPool {
  publish(relays: string[], event: VerifiedEvent): Promise<unknown>[];
  close(relays: string[]): void;
}

/**
 * How long to wait for a relay connection.
 *
 * nostr-tools defaults to three seconds, which is short enough to fail on a
 * slow or freshly woken DNS path: the release workflow failed with
 * "connection failure: connection timed out" while publishing to
 * relay.zapstore.dev from a runner. Thirty seconds is still well inside the
 * CI job budget.
 */
const RELAY_CONNECT_TIMEOUT_MS = 30_000;

/** How many times a publish is retried before the job fails. */
const PUBLISH_ATTEMPTS = 3;

/** Waits between publish attempts. */
const PUBLISH_RETRY_DELAY_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Creates the relay pool the publishing path uses.
 *
 * The connection timeout is longer than the nostr-tools default; see
 * RELAY_CONNECT_TIMEOUT_MS.
 */
export function createRelayPool(): RelayPool {
  return new SimplePool({ maxWaitForConnection: RELAY_CONNECT_TIMEOUT_MS } as never);
}

export interface PublishEventOptions {
  pool: RelayPool;
  relays: string[];
  event: VerifiedEvent;
  /** What the log calls the event, e.g. "publishing kind 32267". */
  label: string;
  attempts?: number;
  retryDelayMs?: number;
  log: (message: string) => void;
}

/**
 * Publishes an event, retrying a relay that is slow to answer.
 *
 * One promise per relay, so every one has to be awaited or a rejected publish
 * becomes an unhandled rejection and the caller reports an event no relay has
 * accepted. A relay that is briefly unreachable or restarting is a transient
 * failure, not a reason to fail the job: the event is signed and can be sent
 * again. Only the last attempt propagates the error.
 */
export async function publishEventWithRetry(options: PublishEventOptions): Promise<void> {
  const attempts = options.attempts ?? PUBLISH_ATTEMPTS;
  const retryDelay = options.retryDelayMs ?? PUBLISH_RETRY_DELAY_MS;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await Promise.all(options.pool.publish(options.relays, options.event));
      return;
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      options.log(`${options.label} failed on attempt ${attempt} of ${attempts}: ${String(error)}`);
      await sleep(retryDelay * attempt);
    }
  }
  throw lastError;
}

export interface PublishedRelease {
  packageId: string;
  version: string;
  versionCode: number;
  certificateSha256: string;
  apkSha256: string;
  apkSize: number;
  /** Where clients will fetch the APK from. */
  apkUrl: string;
  platforms: string[];
  permissions: string[];
  appEvent?: VerifiedEvent;
  assetEvent?: VerifiedEvent;
  releaseEvent?: VerifiedEvent;
  published: boolean;
}

/** Normalises an npub or hex pubkey to hex, for comparison with the signer. */
function pubkeyToHex(value: string): string {
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  const decoded = nip19.decode(value);
  if (decoded.type !== "npub" || typeof decoded.data !== "string") {
    throw new PublishError(`pubkey must be an npub or hex key, got ${decoded.type}`);
  }
  return decoded.data;
}

/**
 * Publishes one release.
 *
 * When the APK comes from a GitHub release its asset URL is used directly, since
 * it is already a durable public location. A locally built APK has to be uploaded
 * to Blossom so that clients have somewhere to fetch it from.
 */
export async function publishRelease(options: PublishOptions): Promise<PublishedRelease> {
  const log = options.log ?? (() => {});
  const { config } = options;
  const channel = options.channel ?? "main";
  const createdAt = Math.floor(Date.now() / 1000);
  const blossomUrl = options.blossomUrl ?? "";

  const apk: ResolvedApk = await resolveApk({
    repository: config.repository,
    token: options.githubToken,
    match: config.match,
    apk: options.apk ?? config.releaseSource,
  });
  log(`APK resolved from ${apk.origin} (${apk.data.byteLength} bytes)`);

  const { manifest, certificateSha256, certificateScheme, platforms } = inspectApk(apk.data);
  const apkSha256 = sha256Hex(apk.data);
  log(
    `${manifest.package} ${manifest.versionName} (code ${manifest.versionCode}), ` +
      `certificate ${certificateSha256.slice(0, 16)}… via ${certificateScheme}`,
  );
  log(`platforms: ${platforms.join(", ")}`);

  if (options.check) {
    if (config.pubkey) log(`config pubkey ${pubkeyToHex(config.pubkey).slice(0, 16)}… (not cross-checked in check mode)`);
    else log("config has no pubkey; the relay will not whitelist this publisher until one is set");
  } else if (!options.signer) {
    throw new PublishError(options.signOnly ? "a signer is required to sign" : "a signer is required to publish");
  } else if (config.pubkey && pubkeyToHex(config.pubkey) !== options.signer.publicKey) {
    // A mismatch here means the relay will not whitelist the publisher and every
    // event would be rejected, so fail before signing anything.
    throw new PublishError(
      "zapstore.yaml pubkey does not match the signing key " +
        `(config ${pubkeyToHex(config.pubkey).slice(0, 16)}…, signer ${options.signer.publicKey.slice(0, 16)}…). ` +
        "The relay verifies these match, so publishing would be rejected.",
    );
  }

  // Every local path is checked before anything is uploaded, so a typo fails
  // immediately instead of after transferring a multi-megabyte APK.
  const localReferences = [apk.url ? "" : apk.origin, config.icon ?? "", ...(config.images ?? [])].filter(Boolean);
  for (const reference of localReferences) {
    if (!/^https?:\/\//i.test(reference) && !existsSync(reference)) {
      throw new PublishError(`${reference} does not exist`);
    }
  }

  const upload = async (reference: string): Promise<string> => {
    if (/^https?:\/\//i.test(reference)) return reference;
    if (!blossomUrl) throw new PublishError(`cannot upload ${reference} without a Blossom URL`);
    const data = await readFile(reference);
    const descriptor = await uploadBlob(data, contentTypeForPath(reference), {
      baseUrl: blossomUrl,
      // The CDN authorises uploads against the publishing identity. Without
      // this the request goes out unauthenticated and is refused with 401.
      signer: options.signer,
    });
    log(`uploaded ${reference} (${data.byteLength} bytes)`);
    return descriptor.url;
  };

  let releaseNotes = "";
  if (config.releaseNotes && existsSync(config.releaseNotes)) {
    releaseNotes = extractReleaseNotes(await readFile(config.releaseNotes, "utf8"), manifest.versionName);
  }

  const base: PublishedRelease = {
    packageId: manifest.package,
    version: manifest.versionName,
    versionCode: manifest.versionCode,
    certificateSha256,
    apkSha256,
    apkSize: apk.data.byteLength,
    apkUrl: apk.url ?? `(would upload ${apk.origin} to Blossom)`,
    platforms,
    permissions: manifest.permissions,
    published: false,
  };

  if (options.check) {
    log("check mode: validated without uploading or publishing");
    return base;
  }

  const signOnly = options.signOnly === true;

  if (!signOnly && !apk.url && !blossomUrl) {
    throw new PublishError("a locally built APK needs a Blossom URL to be uploaded to");
  }

  // In sign mode nothing is uploaded: those writes go to a shared CDN, which is
  // what this mode exists to avoid. The URLs are still populated so the signed
  // events have the shape they will have once published.
  const uploadOrPassThrough = async (reference: string): Promise<string> =>
    signOnly ? reference : upload(reference);

  const pool: RelayPool = options.pool ?? createRelayPool();
  try {
    // Narrowed by the guard above: check mode has already returned.
    const signer = options.signer;
    if (!signer) throw new PublishError("a signer is required to publish");

    const sign = async (template: EventTemplate): Promise<VerifiedEvent> => {
      const signed = await signer.signEvent(template);
      if (signOnly) {
        log(`signed kind ${template.kind} ${signed.id.slice(0, 16)}… (not published)`);
      } else {
        await publishEventWithRetry({
          pool,
          relays: options.relays,
          event: signed,
          label: `publishing kind ${template.kind}`,
          attempts: options.publishAttempts,
          retryDelayMs: options.publishRetryDelayMs,
          log,
        });
        log(`published kind ${template.kind} ${signed.id.slice(0, 16)}…`);
      }
      return signed;
    };

    const appEventTemplate = (icon: string | undefined, images: string[], at: number = createdAt): EventTemplate =>
      buildSoftwareAppEvent({
        packageId: manifest.package,
        name: config.name ?? manifest.label ?? manifest.package,
        description: config.description ?? "",
        summary: config.summary,
        icon,
        images,
        tags: config.tags,
        website: config.website,
        repository: config.repository,
        platforms,
        license: config.license,
        communities: config.communities,
        createdAt: at,
      });

    // The app event is published before anything is uploaded, and deliberately
    // so. The relay whitelists a publisher when the app event reaches it: it
    // fetches zapstore.yaml from the repository and checks the pubkey. Blob
    // uploads are refused until that has happened, so uploading first leaves a
    // brand-new npub permanently stuck on
    // "403 authenticated pubkey is not allowed" with no way to trigger the
    // whitelist that would unblock it.
    //
    // This first version carries no uploaded media, because none exists yet.
    // The enriched version published below must use a strictly later created_at
    // so that it replaces this bare event on the relay (otherwise the icon and
    // images never appear).
    await sign(appEventTemplate(undefined, []));

    const apkUrl = signOnly
      ? (apk.url ?? apkSha256)
      : apk.url ?? (await upload(apk.origin));
    const iconUrl = config.icon ? await uploadOrPassThrough(config.icon) : undefined;
    const imageUrls: string[] = [];
    for (const image of config.images ?? []) {
      imageUrls.push(await uploadOrPassThrough(image));
    }

    // The asset goes first: the release references its event id.
    const assetEvent = await sign(
      buildSoftwareAssetEvent({
        packageId: manifest.package,
        sha256: apkSha256,
        version: manifest.versionName,
        versionCode: manifest.versionCode,
        urls: [apkUrl],
        size: apk.data.byteLength,
        platforms,
        minSdkVersion: manifest.minSdkVersion,
        targetSdkVersion: manifest.targetSdkVersion,
        certificateSha256,
        changelog: releaseNotes,
        createdAt,
      }),
    );

    const releaseEvent = await sign(
      buildSoftwareReleaseEvent({
        packageId: manifest.package,
        version: manifest.versionName,
        channel,
        assetEventId: assetEvent.id,
        assetRelayHint: options.relays[0],
        platforms,
        releaseNotes,
        createdAt,
      }),
    );

    // Use a fresh timestamp so this replaceable event is strictly newer than
    // the bare one published above. Same created_at means the relay may keep
    // the first version and the icon/images never appear in the listing.
    const appEvent = await sign(appEventTemplate(iconUrl, imageUrls, Math.floor(Date.now() / 1000)));

    return { ...base, appEvent, assetEvent, releaseEvent, published: !signOnly };
  } finally {
    // Only touches connections when a pool was actually used.
    if (!signOnly) {
      // Reached only once every publish has resolved, so from here a rejection
      // about the connection going away cannot be a publish failure.
      beginTeardown();
      pool.close(options.relays);
    }
  }
}
