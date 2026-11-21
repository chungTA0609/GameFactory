import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  redactSecretsFromText,
  resolveConfiguredSecret,
  type RedactedSecret
} from "../config/index.js";
import { ChildProcessCommandRunner } from "../static-checks/index.js";
import { evaluateReleaseSigningGate } from "./policy.js";
import type { AndroidReleaseSignRequest, AndroidReleaseSignResult } from "./types.js";

async function sha256File(filePath: string): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (err) => rejectPromise(err));
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

/**
 * Approval-Gated Production Android Release Signer (FCT-P2-03).
 *
 * Security invariants:
 * - Verifies actual source artifact SHA-256 and explicit ReleaseApprovalRecord BEFORE resolving any secret.
 * - Uses `apksigner` (+ optional `zipalign`) for APK and `jarsigner` for AAB (distinct procedures!).
 * - Never passes keystore/key passwords as raw CLI arguments; passes via short-lived child env vars only
 *   and redacts all secrets from any error diagnostics.
 * - Always verifies the signed artifact signature before reporting PASS.
 * - Never auto-publishes (`published: false`, `publishAuthorizationRequired: true`).
 */
export class AndroidReleaseSigner {
  public async signApprovedAndroidRelease(
    request: AndroidReleaseSignRequest
  ): Promise<AndroidReleaseSignResult> {
    const signingTool = request.artifactFormat === "apk" ? "apksigner" : "jarsigner";
    const runner = request.processRunner ?? new ChildProcessCommandRunner();
    const knownSecrets: (RedactedSecret | string)[] = [];

    const finish = (partial: {
      readonly status: AndroidReleaseSignResult["status"];
      readonly executed: boolean;
      readonly errorCode: AndroidReleaseSignResult["errorCode"];
      readonly summary: string;
      readonly sourceArtifactSha256: string | null;
      readonly signedArtifactPath: string | null;
      readonly signedArtifactSha256: string | null;
      readonly signatureVerified: boolean;
    }): AndroidReleaseSignResult => ({
      status: partial.status,
      executed: partial.executed,
      errorCode: partial.errorCode,
      summary: redactSecretsFromText(partial.summary, knownSecrets),
      signingTool,
      sourceArtifactId: request.sourceArtifactId,
      sourceArtifactSha256: partial.sourceArtifactSha256,
      signedArtifactPath: partial.signedArtifactPath,
      signedArtifactSha256: partial.signedArtifactSha256,
      signatureVerified: partial.signatureVerified,
      releaseApprovalId: request.releaseApproval?.id ?? null,
      releaseChannel: request.releaseChannel,
      published: false,
      publishAuthorizationRequired: true,
      completedAtUtc: new Date().toISOString()
    });

    const sourcePath = resolve(request.sourceArtifactPath);
    if (!existsSync(sourcePath)) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_APPROVAL_ARTIFACT_MISMATCH",
        summary: `Source artifact does not exist on disk: "${sourcePath}".`,
        sourceArtifactSha256: null,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    const sourceSha256 = await sha256File(sourcePath);

    // 1. Evaluate explicit human release gate BEFORE accessing any signing secret store!
    const gate = evaluateReleaseSigningGate({
      policy: request.policy,
      projectId: request.projectId,
      featureRecordId: request.featureRecordId,
      specRevisionId: request.specRevisionId,
      specRevision: request.specRevision,
      snapshotHash: request.snapshotHash,
      specApproved: request.specApproved,
      humanReviewCompleted: request.humanReviewCompleted,
      artifactId: request.sourceArtifactId,
      artifactFormat: request.artifactFormat,
      actualArtifactSha256: sourceSha256,
      releaseChannel: request.releaseChannel,
      releaseApproval: request.releaseApproval
    });

    if (!gate.allowed) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: gate.errorCode,
        summary: gate.reason,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    // 2. Resolve Android signing secrets strictly via P0-02 SecretStoreRegistry (never embedded/logged).
    const androidSigning = request.factoryConfig.signing.android;
    let keystorePathSecret: RedactedSecret;
    let keystorePassSecret: RedactedSecret;
    let keyAliasSecret: RedactedSecret;
    let keyPassSecret: RedactedSecret;

    try {
      keystorePathSecret = resolveConfiguredSecret(
        androidSigning.keystorePathSecretRef,
        "signing.android.keystorePathSecretRef",
        "release_sign",
        request.secretStores
      );
      keystorePassSecret = resolveConfiguredSecret(
        androidSigning.keystorePasswordSecretRef,
        "signing.android.keystorePasswordSecretRef",
        "release_sign",
        request.secretStores
      );
      keyAliasSecret = resolveConfiguredSecret(
        androidSigning.keyAliasSecretRef,
        "signing.android.keyAliasSecretRef",
        "release_sign",
        request.secretStores
      );
      keyPassSecret = resolveConfiguredSecret(
        androidSigning.keyPasswordSecretRef,
        "signing.android.keyPasswordSecretRef",
        "release_sign",
        request.secretStores
      );
      knownSecrets.push(keystorePathSecret, keystorePassSecret, keyAliasSecret, keyPassSecret);
    } catch (error) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_CREDENTIALS_MISSING",
        summary: `Signing credentials could not be resolved from secret store: ${error instanceof Error ? error.message : "missing secret"}`,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    const keystoreFilePath = resolve(keystorePathSecret.expose());
    if (!existsSync(keystoreFilePath)) {
      return finish({
        status: "BLOCKED",
        executed: false,
        errorCode: "REL_CREDENTIALS_MISSING",
        summary: "Resolved Android keystore file does not exist on disk.",
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: null,
        signedArtifactSha256: null,
        signatureVerified: false
      });
    }

    const signedPath = resolve(request.outputSignedPath);
    mkdirSync(dirname(signedPath), { recursive: true });

    // Inject short-lived process env vars ONLY during signing invocation and delete immediately in finally.
    const ksPassEnvVar = "FACTORY_SIGN_KS_PASS_EPHEMERAL";
    const keyPassEnvVar = "FACTORY_SIGN_KEY_PASS_EPHEMERAL";
    process.env[ksPassEnvVar] = keystorePassSecret.expose();
    process.env[keyPassEnvVar] = keyPassSecret.expose();

    try {
      if (request.artifactFormat === "apk") {
        const apksignerExe = request.apksignerPath ?? "apksigner";
        const signOut = await runner.run(
          apksignerExe,
          [
            "sign",
            "--ks",
            keystoreFilePath,
            "--ks-key-alias",
            keyAliasSecret.expose(),
            "--ks-pass",
            `env:${ksPassEnvVar}`,
            "--key-pass",
            `env:${keyPassEnvVar}`,
            "--out",
            signedPath,
            sourcePath
          ],
          { cwd: dirname(signedPath), timeoutMs: 120_000 }
        );

        if (!signOut.executed) {
          return finish({
            status: "BLOCKED",
            executed: false,
            errorCode: "REL_SIGNING_TOOL_UNSUPPORTED",
            summary: `apksigner tool unavailable (${signOut.spawnError ?? "spawn failed"}).`,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false
          });
        }
        if (signOut.exitCode !== 0 || !existsSync(signedPath)) {
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
            summary: `apksigner sign failed (exit=${String(signOut.exitCode)}): ${signOut.stderr || signOut.stdout}`,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false
          });
        }

        const verifyOut = await runner.run(apksignerExe, ["verify", "--verbose", signedPath], {
          cwd: dirname(signedPath),
          timeoutMs: 60_000
        });
        if (!verifyOut.executed || verifyOut.exitCode !== 0) {
          try {
            rmSync(signedPath, { force: true });
          } catch {}
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
            summary: `apksigner verify failed (exit=${String(verifyOut.exitCode)}): ${verifyOut.stderr || verifyOut.stdout}`,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false
          });
        }
      } else {
        // AAB signing uses jarsigner (distinct from APK apksigner!).
        const jarsignerExe = request.jarsignerPath ?? "jarsigner";
        copyFileSync(sourcePath, signedPath);

        const signOut = await runner.run(
          jarsignerExe,
          [
            "-sigalg",
            "SHA256withRSA",
            "-digestalg",
            "SHA-256",
            "-keystore",
            keystoreFilePath,
            "-storepass:env",
            ksPassEnvVar,
            "-keypass:env",
            keyPassEnvVar,
            signedPath,
            keyAliasSecret.expose()
          ],
          { cwd: dirname(signedPath), timeoutMs: 120_000 }
        );

        if (!signOut.executed) {
          try {
            rmSync(signedPath, { force: true });
          } catch {}
          return finish({
            status: "BLOCKED",
            executed: false,
            errorCode: "REL_SIGNING_TOOL_UNSUPPORTED",
            summary: `jarsigner tool unavailable (${signOut.spawnError ?? "spawn failed"}).`,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false
          });
        }
        if (signOut.exitCode !== 0) {
          try {
            rmSync(signedPath, { force: true });
          } catch {}
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
            summary: `jarsigner failed for AAB (exit=${String(signOut.exitCode)}): ${signOut.stderr || signOut.stdout}`,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false
          });
        }

        const verifyOut = await runner.run(jarsignerExe, ["-verify", "-strict", signedPath], {
          cwd: dirname(signedPath),
          timeoutMs: 60_000
        });
        if (!verifyOut.executed || verifyOut.exitCode !== 0) {
          try {
            rmSync(signedPath, { force: true });
          } catch {}
          return finish({
            status: "FAIL",
            executed: true,
            errorCode: "REL_SIGNATURE_VERIFICATION_FAILED",
            summary: `jarsigner -verify failed for signed AAB (exit=${String(verifyOut.exitCode)}): ${verifyOut.stderr || verifyOut.stdout}`,
            sourceArtifactSha256: sourceSha256,
            signedArtifactPath: null,
            signedArtifactSha256: null,
            signatureVerified: false
          });
        }
      }

      const signedSha256 = await sha256File(signedPath);
      return finish({
        status: "PASS",
        executed: true,
        errorCode: null,
        summary: `Signed and verified ${request.artifactFormat.toUpperCase()} release candidate via ${signingTool} (sha256=${signedSha256.slice(0, 12)}...); NOT published (separate publishing approval required).`,
        sourceArtifactSha256: sourceSha256,
        signedArtifactPath: signedPath,
        signedArtifactSha256: signedSha256,
        signatureVerified: true
      });
    } finally {
      delete process.env[ksPassEnvVar];
      delete process.env[keyPassEnvVar];
    }
  }
}
