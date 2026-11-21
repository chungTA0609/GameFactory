using UnityEngine;

namespace GameFactory.ItemSelection
{
    /// <summary>
    /// Focused single-file interaction state presenter (sized for small_local edits).
    /// Displays the current item selection state cleanly during Unity Play Mode review.
    /// </summary>
    public sealed class ItemInteractionLabel : MonoBehaviour
    {
        [SerializeField]
        private string currentItemName = "Sample Relic";

        [SerializeField]
        private bool currentSelectedState;

        private GUIStyle labelStyle;

        public string FormattedStateText => FormatStateText(currentItemName, currentSelectedState);

        public static string FormatStateText(string itemName, bool selected)
        {
            var safeName = string.IsNullOrWhiteSpace(itemName) ? "Item" : itemName.Trim();
            var stateWord = selected ? "Selected" : "Idle";
            return safeName + " State: " + stateWord;
        }

        public void UpdateState(string itemName, bool selected)
        {
            currentItemName = itemName;
            currentSelectedState = selected;
        }

        private void OnGUI()
        {
            if (labelStyle == null)
            {
                labelStyle = new GUIStyle(GUI.skin.box)
                {
                    fontSize = 18,
                    alignment = TextAnchor.MiddleLeft
                };
            }

            GUI.Box(new Rect(16f, 16f, 320f, 44f), FormattedStateText, labelStyle);
        }
    }
}
