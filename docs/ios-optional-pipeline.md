# Optional macOS/iOS IPA Build Pipeline (FCT-P2-05)

## Conditional Status & Android MVP Independence

- Marked **OPTIONAL** in the approved implementation backlog.
- Full Xcode archive and signed IPA export **require a macOS runner** with Unity Editor for macOS, Unity iOS Build Support, Xcode + Command Line Tools, Apple signing identity, provisioning profile, and `ExportOptions.plist`.
- When invoked on Windows/Linux or without Xcode/provisioning, `inspectIosToolchain` and `IosBuildPipeline.buildOptionalIosIpa` return **`DEFERRED_PLATFORM_UNAVAILABLE`** without ever failing or blocking Android MVP builds.

## Pipeline Flow & Security Gates

1. **Runner & Toolchain Verification:** macOS (`darwin`), Unity macOS, iOS Build Support, `xcodebuild`, `xcode-select`, keychain signing identity, provisioning profile, `ExportOptions.plist`.
2. **Unity iOS Export (`FactoryBuilder.ExportIos`):** Exports `Unity-iPhone.xcodeproj` using P1-03 spec/lease/worktree guards.
3. **Unsigned Xcode Archive (`xcodebuild archive ... CODE_SIGNING_ALLOWED=NO`).**
4. **Human Release Signing Gate (FCT-P2-03):** Signed IPA export (`xcodebuild -exportArchive`) is blocked fail-closed unless an explicit verified human `ReleaseApprovalRecord` is present.
5. **IPA SHA-256 & Artifact Registration:** Computes IPA SHA-256 and registers as `artifact_type = 'ipa'`.
6. **Separate Publishing Gate:** Uploading to App Store Connect requires a separate explicit `PublishApprovalRecord` (`published: false`, `publishAuthorizationRequired: true`).
