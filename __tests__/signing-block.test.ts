import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  signingCertificateSha256,
  findSigningBlock,
  findCentralDirectoryOffset,
  CertificateNotFoundError,
} from "../src/apk/signing-block.ts";
import { loadApk, loadApkV3 } from "./helpers.ts";

/**
 * Ground truth captured from the Android SDK build tools, not from this parser:
 *
 *   apksigner verify --verbose --print-certs minimal-debug.apk
 *     Verified using v2 scheme (APK Signature Scheme v2): true
 *     Verified using v3 scheme (APK Signature Scheme v3): false
 *     Signer #1 certificate DN: CN=Android Debug, O=Android, C=US
 *     Signer #1 certificate SHA-256 digest: 925d2fef...
 *
 * The certificate is a 791-byte DER encoding, which `openssl x509 -outform der`
 * confirms independently of both this parser and apksigner.
 */
const EXPECTED_CERT_SHA256 =
  "925d2fefa4c7ab702ad35df1cf35ba7976faa7f2b2e0dd76d9b35d0859fe5bf9";

/** The certificate of the v3-signed fixture, as apksigner prints it. */
const EXPECTED_CERT_SHA256_V3 =
  "f0af3dca1093f2a33d5f16200b4fbc0e034846dab04dbbaf8ef0c7d8af290004";

describe("APK signing block", () => {
  test("certificate fingerprint matches apksigner", () => {
    const apk = loadApk();
    const info = signingCertificateSha256(apk);

    assert.equal(info.sha256, EXPECTED_CERT_SHA256);
    assert.equal(info.scheme, "v2");
    assert.equal(info.derLength, 791);
  });

  test("reads a v3 signer, whose SDK range sits inside the signer", () => {
    // Ground truth from the Android SDK build tools, on the v3-signed fixture:
    //
    //   apksigner verify --verbose --print-certs minimal-debug-v3.apk
    //     Verified using v2 scheme (APK Signature Scheme v2): false
    //     Verified using v3 scheme (APK Signature Scheme v3): true
    //     Signer #1 certificate SHA-256 digest: f0af3dca...
    //
    // A v3 signer carries min SDK and max SDK between the signed data and the
    // signatures. A parser that walks it as a v2 signer reads the min SDK as a
    // length and never reaches the certificate.
    const info = signingCertificateSha256(loadApkV3());

    assert.equal(info.sha256, EXPECTED_CERT_SHA256_V3);
    assert.equal(info.scheme, "v3");
  });

  test("locates the signing block adjacent to the central directory", () => {
    const apk = loadApk();
    const cd = findCentralDirectoryOffset(apk);
    const block = findSigningBlock(apk);

    assert.ok(block, "expected a signing block");
    assert.equal(block.pairsEnd, cd - 24);
    assert.equal(apk.toString("latin1", cd - 16, cd), "APK Sig Block 42");
    // The size field is repeated at both ends of the block.
    assert.equal(apk.readBigUInt64LE(block.start), apk.readBigUInt64LE(cd - 24));
  });

  test("reports no signing block for a plain zip", () => {
    // A stored (uncompressed) zip with a single entry, no signing block.
    const zip = Buffer.from(
      "504b0304" + "0a000000" + "00000000" + "00000000" + "00000000" +
      "00000000" + "00000000" + "00000000" + "00000000" + "00000000" +
      "504b0506" + "00000000" + "00000000" + "00000000" + "00000000" +
      "00000000" + "00000000",
      "hex",
    );
    assert.equal(findSigningBlock(zip), undefined);
  });

  test("rejects an archive with no end-of-central-directory record", () => {
    assert.throws(() => findCentralDirectoryOffset(Buffer.alloc(64)), /end-of-central-directory/);
  });

  test("explains a v1-only APK rather than returning a wrong digest", () => {
    // v1/JAR signing keeps the certificate in META-INF and has no signing block.
    const apk = loadApk();
    const stripped = Buffer.from(apk);
    const cd = findCentralDirectoryOffset(stripped);
    stripped.write("PK\0\0", cd - 16, "latin1");

    assert.throws(() => signingCertificateSha256(stripped), CertificateNotFoundError);
    assert.throws(() => signingCertificateSha256(stripped), /v1 \(JAR\) signature/);
  });
});
