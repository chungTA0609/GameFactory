import assert from "node:assert/strict";
import test from "node:test";

import {
  loadTasksSchema,
  validateTasksDocument
} from "../dist/index.js";

const VALID_SCENE = "Assets/Scenes/Phase2IntegrationValidation.unity";

function createBuildTasksDoc(taskOverrides = {}) {
  return {
    schema_version: "1.0",
    feature_id: "phase3-integration-probe",
    spec_revision: "rev-0007",
    review_gate_mode: "per_task",
    tasks: [
      {
        id: "P3_PROBE_ANDROID_DEV_BUILD",
        title: "Build Android Development APK via FactoryBuilder",
        kind: "build",
        complexity: "deterministic",
        handler: "ci_build",
        scenes: [VALID_SCENE],
        depends_on: [],
        scope: [
          "unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs",
          "unity/Assets/Editor/FactoryBuilder.cs",
          "unity/Assets/Scenes/**"
        ],
        max_tokens: 0,
        max_turns: 0,
        compile_retries: 0,
        acceptance: [
          "Unity batchmode FactoryBuilder produces a debug-signed Android Development APK.",
          "Zero production signing and zero publishing operations executed."
        ],
        outputs: ["artifacts/android/development/GameFactory-Development.apk"],
        priority: 50,
        milestone: true,
        end_of_feature: true,
        requires_human_review: true,
        ...taskOverrides
      }
    ]
  };
}

function createSmallLocalTasksDoc(taskOverrides = {}) {
  return {
    schema_version: "1.0",
    feature_id: "phase3-integration-probe",
    spec_revision: "rev-0006",
    review_gate_mode: "per_task",
    tasks: [
      {
        id: "P3_PROBE_SMALL_LOCAL",
        title: "Update XML doc comment in ItemInteractionLabel.cs",
        kind: "code_scene",
        complexity: "small_local",
        handler: "antigravity",
        edit_kind: "text",
        depends_on: [],
        scope: ["unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs"],
        max_tokens: 4000,
        max_turns: 2,
        compile_retries: 1,
        acceptance: ["Comment updated cleanly with zero logic changes."],
        outputs: ["unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs"],
        priority: 100,
        milestone: true,
        end_of_feature: true,
        requires_human_review: true,
        ...taskOverrides
      }
    ]
  };
}

test("P3I-009 contract: tasks schema defines scenes and validates a valid explicit Unity Scene path", () => {
  const schema = loadTasksSchema();
  assert.ok(schema.$defs.task.properties.scenes, "tasks.schema.json must declare scenes");

  const result = validateTasksDocument(createBuildTasksDoc());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.value.document.tasks[0].scenes, [VALID_SCENE]);
});

test("P3I-009 contract: multiple valid scenes preserve exact input ordering", () => {
  const orderedScenes = [
    "Assets/Scenes/Boot.unity",
    "Assets/Scenes/Gameplay.unity",
    "Assets/Scenes/HUD.unity"
  ];
  const result = validateTasksDocument(createBuildTasksDoc({ scenes: orderedScenes }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.value.document.tasks[0].scenes, orderedScenes);
});

test("P3I-009 contract: backward-compatible ci_build task without scenes still validates", () => {
  const doc = createBuildTasksDoc();
  delete doc.tasks[0].scenes;

  const result = validateTasksDocument(doc);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.document.tasks[0].scenes, undefined);
});

test("P3I-009 contract: invalid scene entries, types, paths, extensions, and duplicates are rejected", () => {
  const invalidCases = [
    ["empty array", { scenes: [] }],
    ["non-array string", { scenes: VALID_SCENE }],
    ["non-array object", { scenes: { path: VALID_SCENE } }],
    ["non-string element", { scenes: [123] }],
    ["null element", { scenes: [null] }],
    ["empty string entry", { scenes: [""] }],
    ["whitespace-only entry", { scenes: ["   "] }],
    ["leading/trailing whitespace", { scenes: [` ${VALID_SCENE} `] }],
    ["absolute Windows path", { scenes: ["C:/Assets/Scenes/Main.unity"] }],
    ["absolute Unix path", { scenes: ["/Assets/Scenes/Main.unity"] }],
    ["directory traversal", { scenes: ["Assets/Scenes/../Main.unity"] }],
    ["dot segment", { scenes: ["Assets/./Scenes/Main.unity"] }],
    ["double slash segment", { scenes: ["Assets/Scenes//Main.unity"] }],
    ["URI scheme file://", { scenes: ["file:///Assets/Scenes/Main.unity"] }],
    ["URI scheme https://", { scenes: ["https://example.com/Assets/Scenes/Main.unity"] }],
    ["unsupported .cs extension", { scenes: ["Assets/Scenes/Main.cs"] }],
    ["unsupported .unity.meta extension", { scenes: ["Assets/Scenes/Main.unity.meta"] }],
    ["wildcard path", { scenes: ["Assets/Scenes/*.unity"] }],
    ["outside Assets root", { scenes: ["ProjectSettings/Main.unity"] }],
    ["duplicate exact scene", { scenes: [VALID_SCENE, VALID_SCENE] }],
    ["duplicate case-insensitive scene", { scenes: [VALID_SCENE, VALID_SCENE.toLowerCase()] }]
  ];

  for (const [label, override] of invalidCases) {
    const result = validateTasksDocument(createBuildTasksDoc(override));
    assert.equal(result.ok, false, `Expected validation failure for: ${label}`);
  }
});

test("P3I-009 contract: scenes configuration is rejected on non-build tasks (antigravity, codex, asset_script)", () => {
  const agyResult = validateTasksDocument(createSmallLocalTasksDoc({ scenes: [VALID_SCENE] }));
  assert.equal(agyResult.ok, false, "antigravity task must reject scenes");

  const codexResult = validateTasksDocument(
    createSmallLocalTasksDoc({
      id: "P3_CORE_COMPLEX",
      complexity: "core_complex",
      handler: "codex",
      edit_kind: undefined,
      scenes: [VALID_SCENE]
    })
  );
  assert.equal(codexResult.ok, false, "codex task must reject scenes");

  const assetResult = validateTasksDocument({
    schema_version: "1.0",
    feature_id: "phase3-integration-probe",
    spec_revision: "rev-0007",
    review_gate_mode: "per_task",
    tasks: [
      {
        id: "ASSET_001",
        kind: "asset",
        complexity: "deterministic",
        handler: "asset_script",
        scenes: [VALID_SCENE],
        depends_on: [],
        scope: ["unity/Assets/Art/Stalls/**"],
        max_tokens: 0,
        max_turns: 0,
        compile_retries: 0,
        acceptance: ["Raw asset imported"],
        milestone: true,
        end_of_feature: true,
        requires_human_review: true
      }
    ]
  });
  assert.equal(assetResult.ok, false, "asset_script task must reject scenes");
});

test("P3I-006 contract: explicit edit_kind text/logic validated for antigravity and rejected on invalid values or handlers", () => {
  const textOk = validateTasksDocument(createSmallLocalTasksDoc({ edit_kind: "text" }));
  assert.equal(textOk.ok, true, JSON.stringify(textOk));
  assert.equal(textOk.value.document.tasks[0].edit_kind, "text");

  const logicOk = validateTasksDocument(createSmallLocalTasksDoc({ edit_kind: "logic" }));
  assert.equal(logicOk.ok, true, JSON.stringify(logicOk));
  assert.equal(logicOk.value.document.tasks[0].edit_kind, "logic");

  const invalidKind = validateTasksDocument(createSmallLocalTasksDoc({ edit_kind: "binary" }));
  assert.equal(invalidKind.ok, false, "Invalid edit_kind must be rejected");

  const buildWithEditKind = validateTasksDocument(createBuildTasksDoc({ edit_kind: "text" }));
  assert.equal(buildWithEditKind.ok, false, "ci_build task must reject edit_kind");
});
