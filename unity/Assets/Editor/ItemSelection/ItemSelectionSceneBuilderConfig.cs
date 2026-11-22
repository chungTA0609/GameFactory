#if UNITY_EDITOR
namespace GameFactory.ItemSelection.Editor
{
    /// <summary>
    /// Declarative Unity Editor scene-build configuration constants for the
    /// FCT-P1-10 ItemSelectionSlice vertical slice (TASK-SCENE-001).
    ///
    /// Kept strictly in sync with samples/item-selection-slice/scene-build-job.json
    /// and FactoryBuilder.BuildScene (ADR-08: zero direct .unity YAML editing).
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
    }
}
#endif
