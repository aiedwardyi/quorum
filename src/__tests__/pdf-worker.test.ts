/** The browser loads the PDF worker from public/, so it must match the installed library. */
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"

// Git may check the public copy out with Windows line endings.
const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n")

it("the public PDF worker is the installed pdfjs-dist's own", () => {
  const installed = read("node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs")
  // Compared as a flag: a diff of two minified files would flood the output.
  expect(read("public/pdf.worker.min.mjs") === installed).toBe(true)
})

it("the reader and its worker come from the same build", () => {
  expect(read("src/lib/file-parser.ts")).toContain('import("pdfjs-dist/legacy/build/pdf.mjs")')
})
