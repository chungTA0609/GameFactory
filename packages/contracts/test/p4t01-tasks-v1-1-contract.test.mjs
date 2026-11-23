import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  loadTasksSchema,
  SUPPORTED_TASKS_SCHEMA_VERSIONS,
  TASKS_SCHEMA_VERSION_V1,
  TASKS_SCHEMA_VERSION_V1_1,
  validateAssetManifestDocument,
  validateFeatureSpecBundleConsistency,
  validateTasksDocument
} from "../dist/index.js";

function createSampleAssetManifest(overrides = {}) {
  return {
    schema_version: "1.0",
    feature_id: "interactive-market-stall",
    spec_revision: "rev-0001",
    assets: [
      {
        id: "ART_STALL_SPRITE",
        type: "sprite",
        source: {
          kind: "reuse_existing",
          uri: "Assets/Art/Stalls/stall_sprite.png",
          provenance: "Project internal placeholder",
          license: "Project-Internal-CC0"
        },
        target_path: "Assets/Art/Stalls/stall_sprite.png",
        import_config: {
          importer: "sprite_2d",
          texture_type: "Sprite",
          pixels_per_unit: 100
        },
        depends_on: []
      },
      {
        id: "ART_STALL_ICON",
        type: "ui",
        source: {
          kind: "reuse_existing",
          uri: "Assets/Art/Stalls/stall_icon.png",
          provenance: "Project internal placeholder",
          license: "Project-Internal-CC0"
        },
        target_path: "Assets/Art/Stalls/stall_icon.png",
        import_config: {
          importer: "sprite_2d",
          texture_type: "Sprite",
          pixels_per_unit: 100
        },
        depends_on: ["ART_STALL_SPRITE"]
      }
    ],
    ...overrides
  };
}

function createValidV1_1MultiTaskDocument(overrides = {}) {
  return {
    schema_version: "1.1",
    feature_id: "interactive-market-stall",
    spec_revision: "rev-0001",
    review_gate_mode: "per_task",
    tasks: [
      {
        id: "TASK_T01_GAMEPLAY",
        title: "Implement core MarketStallController",
        kind: "code_scene",
        complexity: "core_complex",
        handler: "codex",
        depends_on: [],
        scope: ["Assets/Scripts/Market/MarketStallController.cs"],
        read_only_scope: ["Assets/Scripts/Core/Interfaces/**"],
        max_tokens: 12000,
        max_turns: 6,
        compile_retries: 2,
        acceptance: ["MarketStallController compiles cleanly."],
        outputs: ["Assets/Scripts/Market/MarketStallController.cs"],
        priority: 10,
        milestone: false,
        end_of_feature: false,
        requires_human_review: true
      },
      {
        id: "TASK_T02_ASSETS",
        title: "Import market stall visual assets",
        kind: "asset",
        complexity: "deterministic",
        handler: "asset_script",
        depends_on: [],
        scope: ["Assets/Art/Stalls/**"],
        asset_ids: ["ART_STALL_SPRITE", "ART_STALL_ICON"],
        max_tokens: 0,
        max_turns: 0,
        compile_retries: 0,
        acceptance: ["All stall assets imported via FactoryBuilder.ImportAssets."],
        outputs: ["Assets/Art/Stalls/stall_sprite.png", "Assets/Art/Stalls/stall_icon.png"],
        priority: 15,
        milestone: false,
        end_of_feature: false,
        requires_human_review: true
      },
      {
        id: "TASK_T03_UI",
        title: "Implement MarketStallView UI formatting",
        kind: "code_scene",
        complexity: "small_local",
        handler: "antigravity",
        edit_kind: "logic",
        depends_on: ["TASK_T01_GAMEPLAY"],
        context_from: ["TASK_T01_GAMEPLAY"],
        scope: ["Assets/Scripts/UI/MarketStallView.cs"],
        read_only_scope: [
          "Assets/Scripts/Core/Interfaces/**",
          "Assets/Scripts/Market/MarketStallController.cs"
        ],
        max_tokens: 4000,
        max_turns: 3,
        compile_retries: 1,
        acceptance: ["MarketStallView renders current stall inventory state."],
        outputs: ["Assets/Scripts/UI/MarketStallView.cs"],
        priority: 20,
        milestone: false,
        end_of_feature: false,
        requires_human_review: true
      },
      {
        id: "TASK_T04_SCENE",
        title: "Assemble MarketStall scene via Editor Builder",
        kind: "code_scene",
        complexity: "core_complex",
        handler: "codex",
        depends_on: ["TASK_T02_ASSETS", "TASK_T03_UI"],
        context_from: ["TASK_T01_GAMEPLAY", "TASK_T02_ASSETS", "TASK_T03_UI"],
        scope: ["Assets/Editor/Builders/MarketStallSceneBuilder.cs"],
        scene_job_path: "Assets/Editor/Jobs/market-stall-scene-job.json",
        max_tokens: 12000,
        max_turns: 6,
        compile_retries: 2,
        acceptance: ["Scene built through FactoryBuilder.BuildScene."],
        outputs: ["Assets/Editor/Builders/MarketStallSceneBuilder.cs"],
        priority: 30,
        milestone: true,
        end_of_feature: false,
        requires_human_review: true
      },
      {
        id: "TASK_T05_BUILD",
        title: "Build Android Development APK",
        kind: "build",
        complexity: "deterministic",
        handler: "ci_build",
        scenes: ["Assets/Scenes/MarketStall.unity"],
        build_profile: {
          target: "android",
          output_format: "apk",
          build_mode: "development"
        },
        depends_on: ["TASK_T04_SCENE"],
        scope: ["Assets/Scenes/**"],
        max_tokens: 0,
        max_turns: 0,
        compile_retries: 0,
        acceptance: ["Debug-signed Development APK built cleanly."],
        outputs: ["artifacts/android/development/MarketStall-Dev.apk"],
        priority: 40,
        milestone: true,
        end_of_feature: true,
        requires_human_review: true
      }
    ],
    ...overrides
  };
}

function createSpecMetadata(docType, featureId, specRevision) {
  return {
    schema_version: "1.0",
    doc_type: docType,
    feature_id: featureId,
    spec_revision: specRevision,
    approval_status: "approved",
    approved_by: "human-owner",
    approved_at: "2026-11-23T12:00:00Z"
  };
}

test("P4-T01: tasks.schema.json declares v1.0/v1.1 versions, all 5 Phase 4 properties, build_profile, and v1.0 exclusion", () => {
  assert.deepEqual(SUPPORTED_TASKS_SCHEMA_VERSIONS, [
    TASKS_SCHEMA_VERSION_V1,
    TASKS_SCHEMA_VERSION_V1_1
  ]);

  const schema = loadTasksSchema();
  assert.deepEqual(schema.properties.schema_version.enum, ["1.0", "1.1"]);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.$defs.task.additionalProperties, false);

  for (const prop of [
    "context_from",
    "read_only_scope",
    "asset_ids",
    "scene_job_path",
    "build_profile"
  ]) {
    assert.ok(schema.$defs.task.properties[prop], `tasks.schema.json must declare ${prop}`);
  }

  assert.equal(schema.$defs.build_profile.additionalProperties, false);
  assert.deepEqual(schema.$defs.build_profile.required, ["target", "output_format", "build_mode"]);
  assert.ok(Array.isArray(schema.allOf) && schema.allOf.length >= 1, "tasks.schema.json must enforce v1.0 exclusion via allOf");
});

test("P4-T01: existing repository v1.0 TASKS.json sample fixtures pass verbatim without modification", () => {
  const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
  const sampleDirs = [
    resolve(repoRoot, "samples", "item-selection-slice", "spec"),
    resolve(repoRoot, "samples", "item-selection-slice", "spec-rev-0002")
  ];

  for (const dir of sampleDirs) {
    const tasksRaw = JSON.parse(readFileSync(resolve(dir, "TASKS.json"), "utf8"));
    const manifestRaw = JSON.parse(readFileSync(resolve(dir, "ASSET_MANIFEST.json"), "utf8"));

    const manifestResult = validateAssetManifestDocument(manifestRaw);
    assert.equal(manifestResult.ok, true, JSON.stringify(manifestResult));

    const tasksResult = validateTasksDocument(tasksRaw, {
      assetManifest: manifestResult.value.document
    });
    assert.equal(tasksResult.ok, true, JSON.stringify(tasksResult));
    assert.equal(tasksResult.value.document.schema_version, "1.0");
  }
});

test("P4-T01 (P4-DEC-001 Option B): schema_version 1.0 rejects each Phase 4 v1.1 field with CTR_UNSUPPORTED_SCHEMA_VERSION", () => {
  const v1BaseTask = {
    id: "TASK_V1_BASE",
    kind: "code_scene",
    complexity: "core_complex",
    handler: "codex",
    depends_on: [],
    scope: ["Assets/Scripts/Core/Sample.cs"],
    max_tokens: 4000,
    max_turns: 2,
    compile_retries: 1,
    acceptance: ["Compiles cleanly."],
    milestone: true,
    end_of_feature: true,
    requires_human_review: true
  };

  const v1Cases = [
    ["context_from", { ...v1BaseTask, context_from: [] }],
    ["read_only_scope", { ...v1BaseTask, read_only_scope: ["Assets/Scripts/Core/Interfaces/**"] }],
    [
      "asset_ids",
      {
        ...v1BaseTask,
        kind: "asset",
        complexity: "deterministic",
        handler: "asset_script",
        max_tokens: 0,
        max_turns: 0,
        compile_retries: 0,
        asset_ids: ["ART_STALL_SPRITE"]
      }
    ],
    ["scene_job_path", { ...v1BaseTask, scene_job_path: "Assets/Editor/Jobs/scene.json" }],
    [
      "build_profile",
      {
        ...v1BaseTask,
        kind: "build",
        complexity: "deterministic",
        handler: "ci_build",
        max_tokens: 0,
        max_turns: 0,
        compile_retries: 0,
        build_profile: { target: "android", output_format: "apk", build_mode: "development" }
      }
    ]
  ];

  for (const [fieldName, task] of v1Cases) {
    const result = validateTasksDocument({
      schema_version: "1.0",
      feature_id: "legacy-v1-feature",
      spec_revision: "rev-0001",
      tasks: [task]
    });
    assert.equal(result.ok, false, `schema_version 1.0 must reject ${fieldName}`);
    assert.ok(
      result.diagnostics.some(
        (d) =>
          d.code === "CTR_UNSUPPORTED_SCHEMA_VERSION" &&
          d.path === `$.tasks[0].${fieldName}`
      ),
      `Expected CTR_UNSUPPORTED_SCHEMA_VERSION at $.tasks[0].${fieldName}, got ${JSON.stringify(result.diagnostics)}`
    );
  }

  for (const badVersion of ["2.0", "1.2", 1.1, "", null]) {
    const res = validateTasksDocument({
      schema_version: badVersion,
      feature_id: "legacy-v1-feature",
      spec_revision: "rev-0001",
      tasks: [v1BaseTask]
    });
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.code === "CTR_UNSUPPORTED_SCHEMA_VERSION"));
  }
});

test("P4-T01: valid v1.1 multi-task DAG validates all 5 optional fields, preserves schema_version 1.1, and supports v1.1 with omitted optional fields", () => {
  const manifest = validateAssetManifestDocument(createSampleAssetManifest());
  assert.equal(manifest.ok, true);

  const doc = createValidV1_1MultiTaskDocument();
  const res = validateTasksDocument(doc, { assetManifest: manifest.value.document });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.document.schema_version, "1.1");
  assert.deepEqual(res.value.document.tasks[0].read_only_scope, ["Assets/Scripts/Core/Interfaces/**"]);
  assert.deepEqual(res.value.document.tasks[1].asset_ids, ["ART_STALL_SPRITE", "ART_STALL_ICON"]);
  assert.deepEqual(res.value.document.tasks[3].context_from, [
    "TASK_T01_GAMEPLAY",
    "TASK_T02_ASSETS",
    "TASK_T03_UI"
  ]);
  assert.equal(
    res.value.document.tasks[3].scene_job_path,
    "Assets/Editor/Jobs/market-stall-scene-job.json"
  );
  assert.deepEqual(res.value.document.tasks[4].build_profile, {
    target: "android",
    output_format: "apk",
    build_mode: "development"
  });

  // Minimal v1.1 document without any Phase 4 fields is also valid
  const minimalV1_1 = validateTasksDocument({
    schema_version: "1.1",
    feature_id: "minimal-v1-1",
    spec_revision: "rev-0001",
    tasks: [
      {
        id: "TASK_ONLY",
        kind: "code_scene",
        complexity: "small_local",
        handler: "antigravity",
        depends_on: [],
        scope: ["Assets/Scripts/UI/SimpleLabel.cs"],
        max_tokens: 2000,
        max_turns: 2,
        compile_retries: 1,
        acceptance: ["Label compiles cleanly."],
        milestone: true,
        end_of_feature: true,
        requires_human_review: true
      }
    ]
  });
  assert.equal(minimalV1_1.ok, true, JSON.stringify(minimalV1_1));
  assert.equal(minimalV1_1.value.document.schema_version, "1.1");
});

test("P4-T01: context_from validates transitive DAG ancestors and fails closed on non-ancestors, self, duplicates, missing IDs, and cycles", () => {
  // Non-ancestor sibling (TASK_T03_UI does NOT depend on TASK_T02_ASSETS)
  const siblingDoc = createValidV1_1MultiTaskDocument();
  siblingDoc.tasks[2].context_from = ["TASK_T01_GAMEPLAY", "TASK_T02_ASSETS"];
  const siblingRes = validateTasksDocument(siblingDoc);
  assert.equal(siblingRes.ok, false);
  assert.ok(
    siblingRes.diagnostics.some(
      (d) =>
        d.code === "CTR_CONTEXT_FROM_NOT_ANCESTOR" &&
        d.path === "$.tasks[2].context_from[1]"
    ),
    JSON.stringify(siblingRes.diagnostics)
  );

  // Downstream dependent referenced in context_from
  const downstreamDoc = createValidV1_1MultiTaskDocument();
  downstreamDoc.tasks[0].context_from = ["TASK_T03_UI"];
  const downstreamRes = validateTasksDocument(downstreamDoc);
  assert.equal(downstreamRes.ok, false);
  assert.ok(
    downstreamRes.diagnostics.some((d) => d.code === "CTR_CONTEXT_FROM_NOT_ANCESTOR"),
    JSON.stringify(downstreamRes.diagnostics)
  );

  // Self-reference
  const selfDoc = createValidV1_1MultiTaskDocument();
  selfDoc.tasks[2].context_from = ["TASK_T03_UI"];
  const selfRes = validateTasksDocument(selfDoc);
  assert.equal(selfRes.ok, false);
  assert.ok(selfRes.diagnostics.some((d) => d.code === "CTR_SELF_DEPENDENCY"));

  // Duplicate context_from entry
  const dupDoc = createValidV1_1MultiTaskDocument();
  dupDoc.tasks[2].context_from = ["TASK_T01_GAMEPLAY", "TASK_T01_GAMEPLAY"];
  const dupRes = validateTasksDocument(dupDoc);
  assert.equal(dupRes.ok, false);
  assert.ok(dupRes.diagnostics.some((d) => d.code === "CTR_DUPLICATE_DEPENDENCY"));

  // Nonexistent task ID
  const missingDoc = createValidV1_1MultiTaskDocument();
  missingDoc.tasks[2].context_from = ["TASK_DOES_NOT_EXIST"];
  const missingRes = validateTasksDocument(missingDoc);
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.diagnostics.some((d) => d.code === "CTR_MISSING_DEPENDENCY"));

  // Invalid type / invalid ID format
  const badTypeDoc = createValidV1_1MultiTaskDocument();
  badTypeDoc.tasks[2].context_from = "TASK_T01_GAMEPLAY";
  assert.equal(validateTasksDocument(badTypeDoc).ok, false);

  const badIdDoc = createValidV1_1MultiTaskDocument();
  badIdDoc.tasks[2].context_from = ["lowercase-invalid"];
  assert.equal(validateTasksDocument(badIdDoc).ok, false);

  // Cyclic depends_on graph terminates cleanly without stack overflow
  const cyclicDoc = createValidV1_1MultiTaskDocument();
  cyclicDoc.tasks[0].depends_on = ["TASK_T03_UI"];
  cyclicDoc.tasks[0].context_from = ["TASK_T01_GAMEPLAY"];
  const cyclicRes = validateTasksDocument(cyclicDoc);
  assert.equal(cyclicRes.ok, false);
  assert.ok(cyclicRes.diagnostics.some((d) => d.code === "CTR_DAG_CYCLE"));
  assert.ok(cyclicRes.diagnostics.some((d) => d.code === "CTR_SELF_DEPENDENCY"));
});

test("P4-T01: read_only_scope enforces ADR-08 (.unity/.prefab/.meta forbidden), path traversal blocking, and allowlist/denylist", () => {
  const adr08Cases = [
    ["scene .unity", ["Assets/Scenes/MarketStall.unity"], "CTR_UNITY_YAML_SCOPE_FORBIDDEN"],
    ["prefab .prefab", ["Assets/Prefabs/Stall.prefab"], "CTR_UNITY_YAML_SCOPE_FORBIDDEN"],
    ["Unity .meta", ["Assets/Scripts/Core/IMarket.cs.meta"], "CTR_UNITY_YAML_SCOPE_FORBIDDEN"],
    ["parent traversal ..", ["Assets/Scripts/../ProjectSettings/TagManager.asset"], "CTR_PATH_TRAVERSAL_FORBIDDEN"],
    ["dot segment", ["Assets/./Scripts/Core/IMarket.cs"], "CTR_PATH_TRAVERSAL_FORBIDDEN"],
    ["Windows drive path", ["C:/Unity/Assets/Scripts/IMarket.cs"], "CTR_ABSOLUTE_PATH_FORBIDDEN"],
    ["Unix root path", ["/Assets/Scripts/IMarket.cs"], "CTR_ABSOLUTE_PATH_FORBIDDEN"],
    ["root wildcard", ["**"], "CTR_OVERBROAD_SCOPE_WILDCARD"],
    ["1-segment wildcard", ["Assets/**"], "CTR_OVERBROAD_SCOPE_WILDCARD"],
    ["protected .git", ["Assets/.git/config"], "CTR_FORBIDDEN_SCOPE_PATH"],
    ["secret .keystore", ["Assets/Secrets/release.keystore"], "CTR_FORBIDDEN_SCOPE_PATH"],
    ["case-insensitive duplicate", ["Assets/Scripts/Core/IMarket.cs", "assets/scripts/core/imarket.cs"], "CTR_INVALID_VALUE"]
  ];

  for (const [label, readOnlyScope, expectedCode] of adr08Cases) {
    const doc = createValidV1_1MultiTaskDocument();
    doc.tasks[0].read_only_scope = readOnlyScope;
    const res = validateTasksDocument(doc);
    assert.equal(res.ok, false, `Expected failure for read_only_scope: ${label}`);
    assert.ok(
      res.diagnostics.some((d) => d.code === expectedCode),
      `Expected ${expectedCode} for ${label}, got ${JSON.stringify(res.diagnostics)}`
    );
  }

  // Respects allowedScopePrefixes and deniedScopePrefixes
  const restrictedDoc = createValidV1_1MultiTaskDocument();
  restrictedDoc.tasks[0].read_only_scope = ["Assets/Other/ReadOnly.cs"];
  const restrictedRes = validateTasksDocument(restrictedDoc, {
    allowedScopePrefixes: ["Assets/Scripts/**", "Assets/Art/**", "Assets/Editor/**", "Assets/Scenes/**"]
  });
  assert.equal(restrictedRes.ok, false);
  assert.ok(
    restrictedRes.diagnostics.some(
      (d) =>
        d.code === "CTR_SCOPE_OUTSIDE_ALLOWLIST" &&
        d.path === "$.tasks[0].read_only_scope[0]"
    )
  );
});

test("P4-T01: asset_ids enforces handler restriction, non-empty unique IDs, and ASSET_MANIFEST.json cross-validation", () => {
  const manifest = validateAssetManifestDocument(createSampleAssetManifest());
  assert.equal(manifest.ok, true);

  // Unknown asset_id via validateTasksDocument({ assetManifest })
  const unknownAssetDoc = createValidV1_1MultiTaskDocument();
  unknownAssetDoc.tasks[1].asset_ids = ["ART_STALL_SPRITE", "ART_MISSING_99"];
  const unknownViaTasks = validateTasksDocument(unknownAssetDoc, {
    assetManifest: manifest.value.document
  });
  assert.equal(unknownViaTasks.ok, false);
  assert.ok(
    unknownViaTasks.diagnostics.some(
      (d) => d.code === "CTR_UNKNOWN_ASSET_ID" && d.path === "$.tasks[1].asset_ids[1]"
    ),
    JSON.stringify(unknownViaTasks.diagnostics)
  );

  // Unknown asset_id via validateFeatureSpecBundleConsistency
  const standaloneTasks = validateTasksDocument(unknownAssetDoc);
  assert.equal(standaloneTasks.ok, true);
  const bundleRes = validateFeatureSpecBundleConsistency({
    gdd: createSpecMetadata("gdd", "interactive-market-stall", "rev-0001"),
    techSpec: createSpecMetadata("tech_spec", "interactive-market-stall", "rev-0001"),
    assetManifest: manifest.value.document,
    tasks: standaloneTasks.value.document
  });
  assert.equal(bundleRes.ok, false);
  assert.ok(
    bundleRes.diagnostics.some(
      (d) => d.code === "CTR_UNKNOWN_ASSET_ID" && d.path === "tasks.tasks[1].asset_ids[1]"
    ),
    JSON.stringify(bundleRes.diagnostics)
  );

  // Valid bundle consistency PASS when all asset_ids exist in ASSET_MANIFEST.json
  const validTasks = validateTasksDocument(createValidV1_1MultiTaskDocument(), {
    assetManifest: manifest.value.document
  });
  assert.equal(validTasks.ok, true);
  const validBundle = validateFeatureSpecBundleConsistency({
    gdd: createSpecMetadata("gdd", "interactive-market-stall", "rev-0001"),
    techSpec: createSpecMetadata("tech_spec", "interactive-market-stall", "rev-0001"),
    assetManifest: manifest.value.document,
    tasks: validTasks.value.document
  });
  assert.equal(validBundle.ok, true, JSON.stringify(validBundle));

  // Empty array, duplicates, bad format, and forbidden handlers
  const emptyAssetsDoc = createValidV1_1MultiTaskDocument();
  emptyAssetsDoc.tasks[1].asset_ids = [];
  assert.equal(validateTasksDocument(emptyAssetsDoc).ok, false);

  const dupAssetsDoc = createValidV1_1MultiTaskDocument();
  dupAssetsDoc.tasks[1].asset_ids = ["ART_STALL_SPRITE", "ART_STALL_SPRITE"];
  const dupRes = validateTasksDocument(dupAssetsDoc);
  assert.equal(dupRes.ok, false);
  assert.ok(dupRes.diagnostics.some((d) => d.code === "CTR_DUPLICATE_ASSET_ID"));

  for (const taskIdx of [0, 2, 4]) {
    const wrongHandlerDoc = createValidV1_1MultiTaskDocument();
    wrongHandlerDoc.tasks[taskIdx].asset_ids = ["ART_STALL_SPRITE"];
    const res = validateTasksDocument(wrongHandlerDoc);
    assert.equal(res.ok, false, `Non-asset_script task at index ${taskIdx} must reject asset_ids`);
    assert.ok(res.diagnostics.some((d) => d.code === "CTR_INVALID_VALUE"));
  }
});

test("P4-T01: scene_job_path enforces code_scene kind, concrete .json file path, and traversal/ADR-08 safety", () => {
  // Allowed on antigravity (kind === "code_scene") as well as codex
  const agyDoc = createValidV1_1MultiTaskDocument();
  agyDoc.tasks[2].scene_job_path = "Assets/Editor/Jobs/ui-scene-job.json";
  const agyRes = validateTasksDocument(agyDoc);
  assert.equal(agyRes.ok, true, JSON.stringify(agyRes));
  assert.equal(agyRes.value.document.tasks[2].scene_job_path, "Assets/Editor/Jobs/ui-scene-job.json");

  // Forbidden on asset and build tasks
  for (const taskIdx of [1, 4]) {
    const badKindDoc = createValidV1_1MultiTaskDocument();
    badKindDoc.tasks[taskIdx].scene_job_path = "Assets/Editor/Jobs/scene.json";
    const res = validateTasksDocument(badKindDoc);
    assert.equal(res.ok, false, `Task index ${taskIdx} must reject scene_job_path`);
    assert.ok(res.diagnostics.some((d) => d.code === "CTR_INVALID_VALUE"));
  }

  const invalidPaths = [
    ["non-string", 123, "CTR_INVALID_TYPE"],
    ["empty string", "", "CTR_INVALID_VALUE"],
    ["non-json .cs", "Assets/Editor/Jobs/scene.cs", "CTR_INVALID_VALUE"],
    ["unity scene .unity", "Assets/Scenes/MarketStall.unity", "CTR_UNITY_YAML_SCOPE_FORBIDDEN"],
    ["meta file .json.meta", "Assets/Editor/Jobs/scene.json.meta", "CTR_UNITY_YAML_SCOPE_FORBIDDEN"],
    ["hidden .json leaf", "Assets/Editor/Jobs/.json", "CTR_INVALID_VALUE"],
    ["wildcard glob", "Assets/Editor/Jobs/*.json", "CTR_INVALID_VALUE"],
    ["trailing slash", "Assets/Editor/Jobs/scene.json/", "CTR_INVALID_VALUE"],
    ["path traversal", "Assets/Editor/../scene.json", "CTR_PATH_TRAVERSAL_FORBIDDEN"],
    ["absolute path", "C:/Repo/Assets/Editor/scene.json", "CTR_ABSOLUTE_PATH_FORBIDDEN"]
  ];

  for (const [label, badPath, expectedCode] of invalidPaths) {
    const doc = createValidV1_1MultiTaskDocument();
    doc.tasks[3].scene_job_path = badPath;
    const res = validateTasksDocument(doc);
    assert.equal(res.ok, false, `Expected failure for scene_job_path: ${label}`);
    assert.ok(
      res.diagnostics.some((d) => d.code === expectedCode),
      `Expected ${expectedCode} for ${label}, got ${JSON.stringify(res.diagnostics)}`
    );
  }
});

test("P4-T01: build_profile enforces ci_build handler, additionalProperties false, and strict target/format pairing", () => {
  const validProfiles = [
    { target: "android", output_format: "apk", build_mode: "development" },
    { target: "android", output_format: "aab", build_mode: "release_candidate" },
    { target: "ios", output_format: "ipa", build_mode: "development" },
    { target: "ios", output_format: "ipa", build_mode: "release_candidate" }
  ];

  for (const profile of validProfiles) {
    const doc = createValidV1_1MultiTaskDocument();
    doc.tasks[4].build_profile = profile;
    const res = validateTasksDocument(doc);
    assert.equal(res.ok, true, `Expected valid build_profile ${JSON.stringify(profile)}: ${JSON.stringify(res)}`);
    assert.deepEqual(res.value.document.tasks[4].build_profile, profile);
  }

  const invalidProfiles = [
    ["non-object string", "android/apk/development", "CTR_INVALID_TYPE"],
    ["unknown extra key", { target: "android", output_format: "apk", build_mode: "development", sign: true }, "CTR_UNKNOWN_KEY"],
    ["missing build_mode", { target: "android", output_format: "apk" }, "CTR_MISSING_REQUIRED"],
    ["invalid target", { target: "webgl", output_format: "apk", build_mode: "development" }, "CTR_INVALID_VALUE"],
    ["invalid build_mode", { target: "android", output_format: "apk", build_mode: "production_signed" }, "CTR_INVALID_VALUE"],
    ["android + ipa mismatch", { target: "android", output_format: "ipa", build_mode: "development" }, "CTR_INVALID_VALUE"],
    ["ios + apk mismatch", { target: "ios", output_format: "apk", build_mode: "development" }, "CTR_INVALID_VALUE"],
    ["ios + aab mismatch", { target: "ios", output_format: "aab", build_mode: "release_candidate" }, "CTR_INVALID_VALUE"]
  ];

  for (const [label, badProfile, expectedCode] of invalidProfiles) {
    const doc = createValidV1_1MultiTaskDocument();
    doc.tasks[4].build_profile = badProfile;
    const res = validateTasksDocument(doc);
    assert.equal(res.ok, false, `Expected failure for build_profile: ${label}`);
    assert.ok(
      res.diagnostics.some((d) => d.code === expectedCode),
      `Expected ${expectedCode} for ${label}, got ${JSON.stringify(res.diagnostics)}`
    );
  }

  // Forbidden on non-ci_build tasks
  for (const taskIdx of [0, 1, 2]) {
    const doc = createValidV1_1MultiTaskDocument();
    doc.tasks[taskIdx].build_profile = {
      target: "android",
      output_format: "apk",
      build_mode: "development"
    };
    const res = validateTasksDocument(doc);
    assert.equal(res.ok, false, `Non-ci_build task at index ${taskIdx} must reject build_profile`);
    assert.ok(res.diagnostics.some((d) => d.code === "CTR_INVALID_VALUE"));
  }
});

test("P4-T01: additionalProperties false rejects unknown root and task keys under v1.1", () => {
  const unknownRoot = createValidV1_1MultiTaskDocument({ unexpected_root: true });
  const rootRes = validateTasksDocument(unknownRoot);
  assert.equal(rootRes.ok, false);
  assert.ok(rootRes.diagnostics.some((d) => d.code === "CTR_UNKNOWN_KEY" && d.path === "$.unexpected_root"));

  const unknownTaskKey = createValidV1_1MultiTaskDocument();
  unknownTaskKey.tasks[0].unexpected_task_prop = "nope";
  const taskRes = validateTasksDocument(unknownTaskKey);
  assert.equal(taskRes.ok, false);
  assert.ok(
    taskRes.diagnostics.some(
      (d) => d.code === "CTR_UNKNOWN_KEY" && d.path === "$.tasks[0].unexpected_task_prop"
    )
  );
});
