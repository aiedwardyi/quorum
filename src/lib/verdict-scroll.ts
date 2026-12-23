/** Puts the card's top edge back at the top of the scroller. */
export function holdAtTop(scroller: HTMLElement, card: HTMLElement) {
  const off = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  if (Math.abs(off) >= 1) scroller.scrollTop += off
}
