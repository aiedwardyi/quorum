/** Token estimate shared by the page and the server, so it must not import server code. */

export function asciiCount(text: string): number {
  let ascii = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++
  return ascii
}

/** ASCII chars / 4 plus 1 per non-ASCII char, so Korean isn't undercounted 4x. */
export function estimateTokens(text: string): number {
  const ascii = asciiCount(text)
  return Math.ceil(ascii / 4) + (text.length - ascii)
}
