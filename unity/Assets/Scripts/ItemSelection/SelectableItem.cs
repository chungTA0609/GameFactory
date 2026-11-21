using System;
using UnityEngine;

namespace GameFactory.ItemSelection
{
    /// <summary>
    /// Minimal selectable gameplay object for the FCT-P1-10 vertical slice.
    /// Tracks selection state, emits <see cref="SelectionChanged"/>, and updates
    /// visual tint on its attached <see cref="Renderer"/> when present.
    /// </summary>
    public sealed class SelectableItem : MonoBehaviour
    {
        [SerializeField]
        private string itemDisplayName = "Sample Relic";

        [SerializeField]
        private Color idleColor = new Color(0.65f, 0.72f, 0.80f, 1.0f);

        [SerializeField]
        private Color selectedColor = new Color(0.98f, 0.74f, 0.18f, 1.0f);

        private Renderer cachedRenderer;
        private bool isSelected;

        public event Action<bool> SelectionChanged;

        public string ItemDisplayName => itemDisplayName;

        public bool IsSelected => isSelected;

        private void Awake()
        {
            cachedRenderer = GetComponent<Renderer>();
            ApplyVisualState();
        }

        public bool ToggleSelection()
        {
            SetSelected(!isSelected);
            return isSelected;
        }

        public void SetSelected(bool selected)
        {
            if (isSelected == selected)
            {
                return;
            }

            isSelected = selected;
            ApplyVisualState();
            SelectionChanged?.Invoke(isSelected);
        }

        private void ApplyVisualState()
        {
            if (cachedRenderer == null)
            {
                return;
            }

            var targetMaterial = cachedRenderer.material;
            if (targetMaterial != null)
            {
                targetMaterial.color = isSelected ? selectedColor : idleColor;
            }
        }
    }
}
