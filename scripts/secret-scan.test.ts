import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { main, mask, scanText } from "./secret-scan"

describe("secret-scan", () => {
  test("detects multiple prefixed tokens on the same line even after a placeholder", () => {
    const placeholder = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("")
    const realKey = ["AKIA", "Z9Y8X7W6V5U4T3S2"].join("")
    const line = `first=${placeholder} second=${realKey}`

    const hits = scanText(".env", line)
    expect(hits).toHaveLength(1)
    expect(hits[0]?.rule).toBe("aws-access-key-id")
    expect(hits[0]?.excerpt).toBe(mask(realKey))
  })

  test("detects both *_API_TOKEN and *_TOKEN rules", () => {
    const first = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"
    const second = "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4"
    const text = `CF_API_TOKEN="${first}"\nOTHER_TOKEN="${second}"`

    const hits = scanText("config.ts", text)
    const rules = hits.map((h) => h.rule)
    expect(rules).toContain("assigned-api-token")
    expect(rules).toContain("token-named-32char-literal")
    expect(hits.some((h) => h.excerpt === mask(second))).toBe(true)
  })

  test("handles trailing slash on root in working-tree-fallback mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "secret-scan-trailing-"))
    try {
      const secretVal = "v9K2mP4qR7tW1xZ8bN3cF6"
      const key = ["APP", "SECRET"].join("_")
      writeFileSync(join(dir, ".env"), `${key}=${secretVal}\n`)

      const logs: string[] = []
      const origLog = console.log
      console.log = (...args: unknown[]) => logs.push(args.join(" "))
      try {
        const code = await main([dir + "/"])
        expect(code).toBe(1)
      } finally {
        console.log = origLog
      }

      expect(logs.some((l) => l.startsWith("MODE|working-tree-fallback"))).toBe(true)
      expect(logs.some((l) => l.startsWith("HIT|.env:1|assigned-secret|"))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("fails closed when all candidate files are unreadable or empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "secret-scan-empty-"))
    const listFile = join(dir, "files.lst")
    try {
      writeFileSync(listFile, "missing-file.env\0")
      const logs: string[] = []
      const origLog = console.log
      console.log = (...args: unknown[]) => logs.push(args.join(" "))
      try {
        const code = await main([dir, "--files-from", listFile])
        expect(code).toBe(2)
      } finally {
        console.log = origLog
      }

      expect(logs.some((l) => l === "MODE|explicit-list")).toBe(true)
      expect(logs.some((l) => l.startsWith("SUMMARY|fail|"))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("fails closed on an oversized candidate even when other files scan clean (ticket 47)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "secret-scan-oversized-"))
    try {
      writeFileSync(join(dir, "clean.txt"), "nothing to see here\n")
      // 2 MiB + change: over MAX_FILE_BYTES, so it cannot be scanned.
      writeFileSync(join(dir, "big-blob.txt"), "x".repeat(2 * 1024 * 1024 + 1))

      const logs: string[] = []
      const origLog = console.log
      console.log = (...args: unknown[]) => logs.push(args.join(" "))
      try {
        const code = await main([dir])
        expect(code).toBe(2)
      } finally {
        console.log = origLog
      }

      expect(logs.some((l) => l.includes("SUMMARY|fail|") && l.includes("big-blob.txt"))).toBe(true)
      expect(logs.some((l) => l.startsWith("SUMMARY|pass|"))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("fails closed on an unreadable candidate even when other files scan clean (ticket 47)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "secret-scan-unreadable-"))
    try {
      writeFileSync(join(dir, "clean.txt"), "nothing to see here\n")
      const locked = join(dir, "locked.txt")
      writeFileSync(locked, "cannot read this\n")
      chmodSync(locked, 0o000)

      const logs: string[] = []
      const origLog = console.log
      console.log = (...args: unknown[]) => logs.push(args.join(" "))
      let code = -1
      try {
        code = await main([dir])
      } finally {
        console.log = origLog
        chmodSync(locked, 0o644)
      }

      expect(code).toBe(2)
      expect(logs.some((l) => l.includes("SUMMARY|fail|") && l.includes("locked.txt"))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
