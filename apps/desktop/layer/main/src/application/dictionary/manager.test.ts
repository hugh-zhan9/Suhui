import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"

import { join } from "pathe"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createNodeRuntime } from "~/runtime/node-runtime"
import { resetMainRuntime, setMainRuntime } from "~/runtime/registry"

import { importEcdictCsvFileToSqlite } from "./ecdict-importer"
import { DictionaryManager, OFFICIAL_ECDICT_EN_CSV_URL } from "./manager"
import { openBetterSqlite3 } from "./sqlite-loader"
import type { DictionaryDownloadProgress } from "./types"

const SAMPLE_ECDICT_CSV = [
  "word,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail,audio",
  'run,rʌn,"v. move fast on foot\\nn. an act of running","v. 跑；运行\\nn. 奔跑",v:60/n:40,5,1,zk gk cet4,320,290,p:ran/d:run/i:running/3:runs,,',
  'ran,ræn,"past tense of run","v. 跑（run的过去式）",v:100,0,0,,0,0,0:run/1:p,,',
  'flywheel,ˈflaɪwiːl,"n. a heavy revolving wheel in a machine","n. 飞轮；惯性轮",n:100,1,0,ielts,28000,24000,s:flywheels,,',
  'easy,ˈiːzi,"adj. achieved without great effort","adj. 容易的；轻松的",a:100,5,1,zk gk cet4,410,380,r:easier/t:easiest,,',
  'long-time,ˈlɒŋtaɪm,"adj. having existed for a long time","adj. 长期的；长久的",a:100,2,0,cet6,14000,12000,,,',
  'perceive,pəˈsiːv,"v. become aware or conscious of","v. 察觉；理解",v:100,3,1,cet4 cet6 toefl,3100,2900,d:perceived/p:perceived/3:perceives/i:perceiving,,',
  '-gamy,-ɡeimi,,"表示：婚姻，性结合",,,,,0,0,,,',
  'butylbenzene,,,"[化] 丁苯",,,,,0,0,,,',
  'superrareword,,,"罕见词",,,,,190000,180000,,,',
].join("\n")

function streamFromString(text: string, chunkSize = 64): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.byteLength; i += chunkSize) {
        controller.enqueue(bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize)))
      }
      controller.close()
    },
  })
}

describe("DictionaryManager & ECDICT SQLite engine", () => {
  let tempDir: string
  let dictsDir: string
  let manager: DictionaryManager

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "suhui-dict-test-"))
    dictsDir = join(tempDir, "dictionaries")
    manager = new DictionaryManager({ dictionariesDir: dictsDir })
  })

  afterEach(() => {
    manager.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it("imports ECDICT CSV with core vocabulary filter, lemma index, and <1ms lookups", async () => {
    const csvPath = join(tempDir, "ecdict-sample.csv")
    writeFileSync(csvPath, SAMPLE_ECDICT_CSV, "utf8")

    const status = await manager.importLocalPack("en", csvPath, { filterCore: true })

    expect(status.installed).toBe(true)
    expect(status.lang).toBe("en")
    expect(status.sizeBytes).toBeGreaterThan(0)
    // Core filter keeps run, flywheel, easy, long-time, perceive (5 core entries)
    // and filters out `-gamy`, `butylbenzene`, `superrareword`, and unranked `ran`
    expect(status.entryCount).toBe(5)
    expect(status.lemmaCount).toBeGreaterThanOrEqual(7)

    // Verify exact lookup & decoded newlines
    const run = manager.lookup("run")
    expect(run).not.toBeNull()
    expect(run?.word).toBe("run")
    expect(run?.lemma).toBe("run")
    expect(run?.phonetic).toBe("rʌn")
    expect(run?.translation).toBe("v. 跑；运行\nn. 奔跑")
    expect(run?.definition).toBe("v. move fast on foot\nn. an act of running")
    expect(run?.collins).toBe(5)
    expect(run?.oxford).toBe(true)

    // Lemma lookups: ran -> run, flywheels -> flywheel, easier -> easy
    const ran = manager.lookup("ran")
    expect(ran?.word).toBe("run")
    expect(ran?.lemma).toBe("run")
    expect(ran?.matchedBy).toBe("lemma_table")

    const flywheels = manager.lookup("flywheels")
    expect(flywheels?.word).toBe("flywheel")
    expect(flywheels?.lemma).toBe("flywheel")

    const easier = manager.lookup("Easier,")
    expect(easier?.word).toBe("easy")
    expect(easier?.lemma).toBe("easy")

    // Possessive & rule lemmatizer fallback
    const possessive = manager.lookup("flywheel's")
    expect(possessive?.word).toBe("flywheel")
    expect(possessive?.lemma).toBe("flywheel")

    // Strip-word (`sw`) hyphen/space variant lookup
    const longTime = manager.lookup("long time")
    expect(longTime?.word).toBe("long-time")
    expect(longTime?.matchedBy).toBe("sw")

    // Filtered low-value words are excluded
    expect(manager.lookup("-gamy")).toBeNull()
    expect(manager.lookup("butylbenzene")).toBeNull()
    expect(manager.lookup("superrareword")).toBeNull()

    // Warm lookup latency check (<1ms average over 200 lookups)
    const start = performance.now()
    for (let i = 0; i < 200; i += 1) {
      expect(manager.lookup("perceiving")?.lemma).toBe("perceive")
    }
    const avgMs = (performance.now() - start) / 200
    expect(avgMs).toBeLessThan(1)
  })

  it("preserves canonical lemma from exchange even when inflected entry itself is stored", async () => {
    const csvPath = join(tempDir, "ecdict-all.csv")
    writeFileSync(csvPath, SAMPLE_ECDICT_CSV, "utf8")

    // filterCore=false imports both `run` and `ran` rows
    await manager.importLocalPack("en", csvPath, { filterCore: false })

    const ran = manager.lookup("ran")
    expect(ran?.word).toBe("ran")
    expect(ran?.lemma).toBe("run")
    expect(ran?.matchedBy).toBe("exact")
  })

  it("imports an official ECDICT stardict SQLite file into compact local en.sqlite", async () => {
    const sourceSqlitePath = join(tempDir, "stardict-source.db")
    const sourceDb = openBetterSqlite3(sourceSqlitePath)
    sourceDb.exec(`
      CREATE TABLE stardict (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        word VARCHAR(64) COLLATE NOCASE NOT NULL UNIQUE,
        sw VARCHAR(64) COLLATE NOCASE NOT NULL,
        phonetic VARCHAR(64),
        definition TEXT,
        translation TEXT,
        pos VARCHAR(16),
        collins INTEGER DEFAULT 0,
        oxford INTEGER DEFAULT 0,
        tag VARCHAR(64),
        bnc INTEGER DEFAULT 0,
        frq INTEGER DEFAULT 0,
        exchange TEXT
      );
    `)
    sourceDb
      .prepare(
        `INSERT INTO stardict (word, sw, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "flywheel",
        "flywheel",
        "ˈflaɪwiːl",
        "n. heavy wheel",
        "n. 飞轮",
        "n:100",
        1,
        0,
        "ielts",
        25000,
        21000,
        "s:flywheels",
      )
    sourceDb
      .prepare(
        `INSERT INTO stardict (word, sw, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "easy",
        "easy",
        "ˈiːzi",
        "adj. simple",
        "adj. 容易的",
        "a:100",
        5,
        1,
        "zk",
        400,
        350,
        "r:easier/t:easiest",
      )
    sourceDb.close()

    const status = await manager.importLocalPack("en", sourceSqlitePath, { filterCore: true })
    expect(status.installed).toBe(true)
    expect(status.entryCount).toBe(2)
    expect(manager.lookup("flywheels")?.lemma).toBe("flywheel")
    expect(manager.lookup("easier")?.lemma).toBe("easy")
  })

  it("performs atomic install and preserves existing pack if a subsequent import fails", async () => {
    const validCsv = join(tempDir, "valid.csv")
    writeFileSync(validCsv, SAMPLE_ECDICT_CSV, "utf8")
    await manager.importLocalPack("en", validCsv, { filterCore: true })
    expect(manager.lookup("run")?.lemma).toBe("run")

    const corruptCsv = join(tempDir, "corrupt.csv")
    writeFileSync(corruptCsv, "not_a_word_header,foo\nbar,baz\n", "utf8")
    await expect(manager.importLocalPack("en", corruptCsv)).rejects.toThrow(
      /missing required 'word'/,
    )

    // Zero leftover .tmp files in dictionaries directory
    const files = readdirSync(dictsDir)
    expect(files.filter((f) => f.includes(".tmp"))).toEqual([])

    // Existing valid pack remains intact and queryable
    expect(manager.getPackStatus("en").installed).toBe(true)
    expect(manager.lookup("run")?.lemma).toBe("run")
  })

  it("streams downloadPack with progress events and installs atomically", async () => {
    const payloadBytes = new TextEncoder().encode(SAMPLE_ECDICT_CSV).byteLength
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(streamFromString(SAMPLE_ECDICT_CSV, 96), {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-length": String(payloadBytes),
        },
      }),
    )

    const dlManager = new DictionaryManager({
      dictionariesDir: dictsDir,
      fetchImpl: fetchMock,
    })

    const progressEvents: DictionaryDownloadProgress[] = []
    try {
      const status = await dlManager.downloadPack("en", (p) => progressEvents.push(p))
      expect(fetchMock).toHaveBeenCalledWith(
        OFFICIAL_ECDICT_EN_CSV_URL,
        expect.objectContaining({ method: "GET" }),
      )
      expect(status.installed).toBe(true)
      expect(status.entryCount).toBe(5)
      expect(progressEvents.some((p) => p.phase === "downloading")).toBe(true)
      expect(progressEvents.some((p) => p.phase === "installing")).toBe(true)
      expect(progressEvents.at(-1)?.phase).toBe("done")
      expect(progressEvents.at(-1)?.percent).toBe(100)
      expect(dlManager.lookup("ran")?.lemma).toBe("run")
    } finally {
      dlManager.close()
    }
  })

  it("aborts cleanly on HTTP error or stalled download without leaving temp files", async () => {
    const httpErrManager = new DictionaryManager({
      dictionariesDir: dictsDir,
      fetchImpl: vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response("unavailable", { status: 503 })),
    })
    await expect(httpErrManager.downloadPack("en")).rejects.toThrow(/HTTP 503/)
    expect(httpErrManager.getPackStatus("en").installed).toBe(false)
    httpErrManager.close()

    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("word,phonetic,definition,translation\n"))
        // Never closes -> triggers idle chunk timeout
      },
    })
    const timeoutManager = new DictionaryManager({
      dictionariesDir: dictsDir,
      fetchImpl: vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(stalledStream, { status: 200 })),
      idleChunkTimeoutMs: 80,
      downloadTimeoutMs: 500,
    })
    await expect(timeoutManager.downloadPack("en")).rejects.toThrow(/stalled|timed out/i)
    const files = existsSync(dictsDir) ? readdirSync(dictsDir) : []
    expect(files.filter((f) => f.includes(".tmp"))).toEqual([])
    expect(existsSync(join(dictsDir, "en.sqlite"))).toBe(false)
    timeoutManager.close()
  })

  it("handles missing packs, pack removal, listing, and invalid language codes safely", async () => {
    // Missing pack returns null without creating a sqlite file
    expect(manager.lookup("run", "en")).toBeNull()
    expect(manager.lookup("食べる", "ja")).toBeNull()
    expect(existsSync(join(dictsDir, "en.sqlite"))).toBe(false)
    expect(manager.getPackStatus("en").installed).toBe(false)

    // Invalid language code rejected (no path traversal)
    expect(() => manager.getPackStatus("../etc/passwd")).toThrow(/Invalid dictionary language code/)

    // Import -> verify listed -> remove -> verify gone
    const outPath = join(dictsDir, "en.sqlite")
    const csvPath = join(tempDir, "sample.csv")
    writeFileSync(csvPath, SAMPLE_ECDICT_CSV, "utf8")
    await importEcdictCsvFileToSqlite(csvPath, outPath, { filterCore: true })

    expect(manager.lookup("easier")?.lemma).toBe("easy")
    const packs = manager.listPacks()
    expect(packs.find((p) => p.lang === "en")?.installed).toBe(true)

    expect(manager.removePack("en")).toBe(true)
    expect(manager.removePack("en")).toBe(false)
    expect(existsSync(outPath)).toBe(false)
    expect(manager.getPackStatus("en").installed).toBe(false)
    expect(manager.lookup("easier")).toBeNull()
  })

  it("resolves <userData>/dictionaries via MainRuntime and parses BOM/CRLF/escaped quotes across 7-byte UTF-8 chunks", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "suhui-dict-runtime-"))
    const runtime = createNodeRuntime({ dataDir: runtimeDir })
    setMainRuntime(runtime)

    const csvWithBomAndQuotes = [
      "\uFEFFword,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail,audio",
      'quibble,ˈkwɪbl,"v. argue over ""tiny"" details","v. 吹毛求疵；诡辩\\nn. 遁词",v:50/n:50,1,0,gre,15000,14000,d:quibbled/p:quibbled/i:quibbling,,',
    ].join("\r\n")

    const runtimeManager = new DictionaryManager({
      fetchImpl: vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        // 7-byte chunks split right across multi-byte UTF-8 Chinese characters
        new Response(streamFromString(csvWithBomAndQuotes, 7), { status: 200 }),
      ),
    })

    try {
      expect(runtimeManager.getPackFilePath("en")).toBe(
        join(runtimeDir, "dictionaries", "en.sqlite"),
      )
      const status = await runtimeManager.downloadPack("en")
      expect(status.installed).toBe(true)
      expect(status.entryCount).toBe(1)

      const entry = runtimeManager.lookup("quibbling")
      expect(entry?.word).toBe("quibble")
      expect(entry?.lemma).toBe("quibble")
      expect(entry?.definition).toBe('v. argue over "tiny" details')
      expect(entry?.translation).toBe("v. 吹毛求疵；诡辩\nn. 遁词")
    } finally {
      runtimeManager.close()
      resetMainRuntime()
      rmSync(runtimeDir, { recursive: true, force: true })
    }
  })
})
