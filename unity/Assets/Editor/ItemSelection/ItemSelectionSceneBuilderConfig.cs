#if UNITY_EDITOR
using System;
using UnityEditor;
using UnityEngine;

namespace GameFactory.ItemSelection.Editor
{
    /// <summary>
    /// Declarative Unity Editor scene-build configuration and invocation helper for the
    /// FCT-P1-10 ItemSelectionSlice vertical slice (TASK-SCENE-001).
    ///
    /// Delegates scene creation exclusively to FactoryBuilder.BuildSceneFromJson so all
    /// .unity and .meta mutations occur through Unity Editor APIs (ADR-08).
    /// </summary>
    public static class ItemSelectionSceneBuilderConfig
    {
        public const string ScenePath = "Assets/Scenes/ItemSelectionSlice.unity";
        public const string SceneSetup = "default_camera_and_light";

        public const string SelectableItemScriptPath = "Assets/Scripts/ItemSelection/SelectableItem.cs";
        public const string SelectableItemTypeName = "GameFactory.ItemSelection.SelectableItem";

        public const string InteractionLabelScriptPath = "Assets/Scripts/ItemSelection/ItemInteractionLabel.cs";
        public const string InteractionLabelTypeName = "GameFactory.ItemSelection.ItemInteractionLabel";

        public const string SelectionControllerScriptPath = "Assets/Scripts/ItemSelection/ItemSelectionController.cs";
        public const string SelectionControllerTypeName = "GameFactory.ItemSelection.ItemSelectionController";

        public static string BuildDefaultJobDescriptorJson(bool allowOverwrite = true)
        {
            var overwriteLiteral = allowOverwrite ? "true" : "false";
            return string.Concat(
                "{\n",
                "  \"schemaVersion\": \"1.0\",\n",
                "  \"invocationId\": \"item-selection-editor-helper\",\n",
                "  \"operation\": \"build_scene\",\n",
                "  \"buildScene\": {\n",
                "    \"scenePath\": \"", ScenePath, "\",\n",
                "    \"allowOverwrite\": ", overwriteLiteral, ",\n",
                "    \"setup\": \"", SceneSetup, "\",\n",
                "    \"nodes\": [\n",
                "      {\n",
                "        \"parentIndex\": -1,\n",
                "        \"name\": \"SelectableItemCube\",\n",
                "        \"active\": true,\n",
                "        \"tag\": \"Untagged\",\n",
                "        \"primitiveType\": \"Cube\",\n",
                "        \"hasPosition\": true,\n",
                "        \"position\": { \"x\": 0, \"y\": 0, \"z\": 0 },\n",
                "        \"hasRotationEuler\": false,\n",
                "        \"hasScale\": true,\n",
                "        \"scale\": { \"x\": 1.5, \"y\": 1.5, \"z\": 1.5 },\n",
                "        \"components\": [\"BoxCollider\"],\n",
                "        \"scriptComponents\": [\n",
                "          {\n",
                "            \"scriptPath\": \"", SelectableItemScriptPath, "\",\n",
                "            \"typeName\": \"", SelectableItemTypeName, "\"\n",
                "          }\n",
                "        ]\n",
                "      },\n",
                "      {\n",
                "        \"parentIndex\": -1,\n",
                "        \"name\": \"ItemInteractionStateUI\",\n",
                "        \"active\": true,\n",
                "        \"tag\": \"Untagged\",\n",
                "        \"hasPosition\": false,\n",
                "        \"hasRotationEuler\": false,\n",
                "        \"hasScale\": false,\n",
                "        \"components\": [],\n",
                "        \"scriptComponents\": [\n",
                "          {\n",
                "            \"scriptPath\": \"", InteractionLabelScriptPath, "\",\n",
                "            \"typeName\": \"", InteractionLabelTypeName, "\"\n",
                "          }\n",
                "        ]\n",
                "      },\n",
                "      {\n",
                "        \"parentIndex\": -1,\n",
                "        \"name\": \"ItemSelectionController\",\n",
                "        \"active\": true,\n",
                "        \"tag\": \"Untagged\",\n",
                "        \"hasPosition\": false,\n",
                "        \"hasRotationEuler\": false,\n",
                "        \"hasScale\": false,\n",
                "        \"components\": [],\n",
                "        \"scriptComponents\": [\n",
                "          {\n",
                "            \"scriptPath\": \"", SelectionControllerScriptPath, "\",\n",
                "            \"typeName\": \"", SelectionControllerTypeName, "\"\n",
                "          }\n",
                "        ]\n",
                "      }\n",
                "    ]\n",
                "  }\n",
                "}\n"
            );
        }

        [MenuItem("Tools/GameFactory/Build Item Selection Slice Scene")]
        public static bool BuildItemSelectionSliceScene()
        {
            string summary;
            var ok = FactoryBuilder.BuildSceneFromJson(BuildDefaultJobDescriptorJson(true), out summary);
            if (ok)
            {
                Debug.Log("[ItemSelectionSceneBuilderConfig] " + summary);
            }
            else
            {
                Debug.LogError("[ItemSelectionSceneBuilderConfig] " + summary);
            }
            return ok;
        }
    }
}
#endif
