/** A ref: when the element goes with focus inside, the card around it takes the focus. */
export const keepFocusInCard = (element: HTMLElement | null) => () => {
  if (element?.contains(element.ownerDocument.activeElement)) element.closest("section")?.focus();
};
