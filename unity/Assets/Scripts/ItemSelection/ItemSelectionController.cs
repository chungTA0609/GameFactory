using UnityEngine;

namespace GameFactory.ItemSelection
{
    /// <summary>
    /// Minimal pointer/tap interaction controller for the FCT-P1-10 vertical slice.
    /// Raycasts clicks from <see cref="Camera.main"/> against <see cref="SelectableItem"/>
    /// instances and forwards the latest state to <see cref="ItemInteractionLabel"/>.
    /// </summary>
    public sealed class ItemSelectionController : MonoBehaviour
    {
        [SerializeField]
        private SelectableItem defaultItem;

        [SerializeField]
        private ItemInteractionLabel interactionLabel;

        private void Start()
        {
            if (defaultItem == null)
            {
                defaultItem = FindObjectOfType<SelectableItem>();
            }

            if (interactionLabel == null)
            {
                interactionLabel = FindObjectOfType<ItemInteractionLabel>();
            }

            if (defaultItem != null && interactionLabel != null)
            {
                interactionLabel.UpdateState(defaultItem.ItemDisplayName, defaultItem.IsSelected);
            }
        }

        private void Update()
        {
            if (!Input.GetMouseButtonDown(0))
            {
                return;
            }

            var mainCamera = Camera.main;
            if (mainCamera == null)
            {
                return;
            }

            var ray = mainCamera.ScreenPointToRay(Input.mousePosition);
            RaycastHit hit;
            if (!Physics.Raycast(ray, out hit))
            {
                return;
            }

            var hitItem = hit.collider != null ? hit.collider.GetComponent<SelectableItem>() : null;
            if (hitItem == null)
            {
                return;
            }

            var nextSelected = hitItem.ToggleSelection();
            if (interactionLabel != null)
            {
                interactionLabel.UpdateState(hitItem.ItemDisplayName, nextSelected);
            }
        }
    }
}
