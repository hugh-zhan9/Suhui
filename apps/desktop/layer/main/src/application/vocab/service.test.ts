import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"

import { sqliteMigrations } from "@suhui/database/drizzle/sqlite-baseline"
import { resetRuntimeDbType, setRuntimeDbType } from "@suhui/database/schemas/runtime"
import * as schema from "@suhui/database/schemas/sqlite"
import { drizzle } from "drizzle-orm/sqlite-proxy"
import { join } from "pathe"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DictionaryManager } from "../dictionary/manager"
import type { DictionaryDownloadProgress } from "../dictionary/types"
import type { AiContextExplanation as RawAiContextExplanation } from "./ai-explain"
import { VocabApplicationService, vocabApplicationService } from "./index"

const { database, runTrackedOperation } = vi.hoisted(() => ({
  database: { db: undefined as any },
  runTrackedOperation: vi.fn((operation: () => Promise<unknown>) => operation()),
}))

vi.mock("@suhui/database/db", () => ({
  get db() {
    return database.db
  },
}))

vi.mock("~/manager/db", () => ({
  DBManager: {
    getDB: () => database.db,
    runTrackedOperation,
  },
}))

const SAMPLE_ECDICT_CSV = [
  "word,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail,audio",
  'run,rʌn,"v. move fast on foot\\nn. an act of running","v. 跑；运行\\nn. 奔跑",v:60/n:40,5,1,zk gk cet4,320,290,p:ran/d:run/i:running/3:runs,,',
  'flywheel,ˈflaɪwiːl,"n. a heavy revolving wheel in a machine","n. 飞轮；惯性轮",n:100,1,0,ielts,28000,24000,s:flywheels,,',
  'perceive,pəˈsiːv,"v. become aware or conscious of","v. 察觉；理解",v:100,3,1,cet4 cet6 toefl,3100,2900,d:perceived/p:perceived/3:perceives/i:perceiving,,',
  'cook,kʊk,"v. prepare food by heating","v. 烹饪；煮",v:80/n:20,4,1,zk gk cet4,1900,1800,p:cooked/d:cooked/i:cooking/3:cooks,,',
  'moat,məʊt,"n. a deep wide ditch surrounding a castle","n. 护城河",n:100,2,0,toefl,18000,16000,s:moats,,',
].join("\n")

const T0 = Date.UTC(2026, 11, 19, 8, 0, 0)
const DAY_MS = 86_400_000

const raw = new DatabaseSync(":memory:")
for (const migration of sqliteMigrations) {
  for (const statement of migration.statements) {
    raw.exec(statement)
  }
}

database.db = drizzle(
  async (sql, params, method) => {
    const statement = raw.prepare(sql)
    if (method === "run") {
      statement.run(...(params as never[]))
      return { rows: [] }
    }
    statement.setReturnArrays(true)
    const rows = statement.all(...(params as never[])) as unknown as unknown[][]
    return { rows: method === "get" ? (rows[0] ?? []) : rows }
  },
  { schema },
)

function streamFromString(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function seedBaseTables() {
  raw.exec(`
    DELETE FROM vocab_contexts;
    DELETE FROM vocab_items;
    DELETE FROM translations;
    DELETE FROM x_entry_replies;
    DELETE FROM entries;
    DELETE FROM feeds;
  `)

  raw.exec(`
    INSERT INTO feeds (id, title, url) VALUES
      ('feed-rss', 'Stratechery', 'https://stratechery.com/feed/'),
      ('feed-x', 'X Following', 'x://timeline/following');

    INSERT INTO entries (id, title, url, feed_id, guid, content, source_content, inserted_at, published_at) VALUES
      (
        'entry-rss-1',
        'AI Flywheels at Scale',
        'https://stratechery.com/flywheels',
        'feed-rss',
        'g-rss-1',
        '<p>We run quick checks daily.</p><p>She decided to <strong>run</strong> a marathon in autumn. The <em>flywheel</em> compounds over time.</p><p>Let us run tests again.</p>',
        '<p>Perceiving subtle shifts in distribution builds a durable moat.</p>',
        1000,
        1000
      ),
      (
        'entry-rss-2',
        'Compounding Distribution',
        'https://stratechery.com/compounding',
        'feed-rss',
        'g-rss-2',
        '<p>Teams building data flywheels win slowly and then all at once.</p>',
        NULL,
        2000,
        2000
      ),
      (
        'entry-x-1',
        'X Thread @dev',
        'https://x.com/dev/status/100',
        'feed-x',
        'x-100',
        '<p>Shipping v2 soon, stay tuned.</p>',
        NULL,
        3000,
        3000
      );

    INSERT INTO translations (entry_id, language, content, readability_content, source_hash, created_at) VALUES
      (
        'entry-rss-1',
        'zh-CN',
        '<p>我们每天都做快速检查。</p><p>她决定在秋天跑一场马拉松。这个 flywheel 飞轮效应会随时间复利增长。</p>',
        '<p>察觉分发渠道的细微变化能建立持久的护城河。</p>',
        'hash-1',
        '2026-12-19T00:00:00.000Z'
      );

    INSERT INTO x_entry_replies (id, entry_id, parent_id, author_name, author_handle, content_html, published_at, like_count, reply_count, fetched_at) VALUES
      ('reply-1', 'entry-x-1', NULL, 'Alice', 'alice', '<p>Let them cook, this v2 launch looks wild!</p>', 3100, 42, 3, 3500),
      ('reply-2', 'entry-x-1', NULL, 'Bob', 'bob', '<p>I usually cook pasta while reading release notes.</p>', 3200, 5, 0, 3500);
  `)
}

describe("VocabApplicationService", () => {
  let tempDir: string
  let dictsDir: string
  let dictManager: DictionaryManager
  let nowValue: number
  let explainMock: ReturnType<typeof vi.fn>
  let service: VocabApplicationService

  beforeEach(() => {
    setRuntimeDbType("sqlite")
    seedBaseTables()
    runTrackedOperation.mockClear()

    tempDir = mkdtempSync(join(tmpdir(), "suhui-vocab-app-test-"))
    dictsDir = join(tempDir, "dictionaries")
    nowValue = T0

    const mockFetch = vi.fn(async () => {
      return new Response(streamFromString(SAMPLE_ECDICT_CSV), {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-length": String(Buffer.byteLength(SAMPLE_ECDICT_CSV, "utf8")),
        },
      })
    })

    dictManager = new DictionaryManager({
      dictionariesDir: dictsDir,
      fetchImpl: mockFetch as unknown as typeof globalThis.fetch,
    })

    explainMock = vi.fn(
      async (): Promise<RawAiContextExplanation> => ({
        contextMeaning: "在科技圈俚语中表示“放手让他们大展身手 / 做出好东西”。",
        slangOrNuance: '源自英文网络热梗 "let him cook"。',
        grammarNotes: "常用固定句式：let + sb + cook。",
        examples: [
          "Let the engineering team cook — the architecture is super clean.",
          "Don't interrupt her now, let her cook.",
        ],
        rawMarkdown: [
          "### 语境释义\n在科技圈俚语中表示“放手让他们大展身手 / 做出好东西”。",
          '### 俚语与细微含义\n源自英文网络热梗 "let him cook"。',
          "### 搭配与句法\n常用固定句式：let + sb + cook。",
          "### 例句\n- Let the engineering team cook — the architecture is super clean.\n- Don't interrupt her now, let her cook.",
        ].join("\n\n"),
      }),
    )

    service = new VocabApplicationService({
      dictionaryManager: dictManager,
      explainInContextImpl: explainMock,
      now: () => nowValue,
    })
  })

  afterEach(() => {
    dictManager?.close()
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
    resetRuntimeDbType()
  })

  afterAll(() => {
    raw.close()
  })

  async function installSampleEnglishDict() {
    const csvPath = join(tempDir, "ecdict.csv")
    writeFileSync(csvPath, SAMPLE_ECDICT_CSV, "utf8")
    return service.importDictionaryPack("en", csvPath, { filterCore: true })
  }

  describe("1. Dictionary pack lifecycle & <1ms lookupWord", () => {
    it("manages pack listing, status, download, import, removal, and lookup with saved-word hydration", async () => {
      const initialPacks = service.listDictionaryPacks()
      expect(initialPacks).toHaveLength(1)
      expect(initialPacks[0]).toMatchObject({
        lang: "en",
        state: "not_installed",
        installed: false,
        filePath: null,
        fileSizeBytes: null,
        entryCount: null,
      })

      // Without installed dictionary pack, lookupWord still resolves lemma via rule lemmatizer
      const beforePack = await service.lookupWord("Running,", "en")
      expect(beforePack).toEqual({
        entry: null,
        normalizedTerm: "running",
        lemma: "run",
        existingItem: null,
      })

      // Download pack with progress reporting
      const progressEvents: DictionaryDownloadProgress[] = []
      const downloaded = await service.downloadDictionaryPack("en", (p) => progressEvents.push(p), {
        filterCore: true,
      })
      expect(downloaded.state).toBe("installed")
      expect(downloaded.installed).toBe(true)
      expect(downloaded.filePath).toContain("en.sqlite")
      expect(downloaded.fileSizeBytes).toBeGreaterThan(0)
      expect(downloaded.entryCount).toBe(5)
      expect(progressEvents.some((p) => p.phase === "done" && p.percent === 100)).toBe(true)

      // Lookup inflected form hits local SQLite pack and returns shared DictionaryEntry shape
      const lookupBeforeSave = await service.lookupWord("Ran!", "en-US")
      expect(lookupBeforeSave.normalizedTerm).toBe("ran")
      expect(lookupBeforeSave.lemma).toBe("run")
      expect(lookupBeforeSave.existingItem).toBeNull()
      expect(lookupBeforeSave.entry).toMatchObject({
        word: "run",
        lemma: "run",
        lang: "en",
        phonetic: "rʌn",
        oxford: true,
        collins: 5,
      })

      // Save word and verify subsequent lookupWord finds existingItem with contexts
      const saved = await service.saveWord({
        term: "running",
        lang: "en",
        context: {
          entryId: "entry-rss-1",
          source: "rss",
          sentence: "She decided to run a marathon in autumn.",
          quote: "run",
        },
      })
      const lookupAfterSave = await service.lookupWord("ran", "en")
      expect(lookupAfterSave.existingItem?.id).toBe(saved.item.id)
      expect(lookupAfterSave.existingItem?.contexts).toHaveLength(1)
      expect(lookupAfterSave.existingItem?.contexts[0]?.articleTitle).toBe("AI Flywheels at Scale")

      // Remove pack and re-import locally
      expect(service.removeDictionaryPack("en")).toBe(true)
      expect(service.getDictionaryPackStatus("en").state).toBe("not_installed")
      expect(service.removeDictionaryPack("en")).toBe(false)

      const imported = await installSampleEnglishDict()
      expect(imported.installed).toBe(true)
      expect(imported.state).toBe("installed")
      expect(imported.entryCount).toBe(5)
    })

    it("rejects invalid language codes, empty terms, and empty file paths", async () => {
      expect(() => service.getDictionaryPackStatus("../etc")).toThrow("Invalid language code")
      expect(() => service.getDictionaryPackStatus("   ")).toThrow("Invalid language code")
      await expect(service.lookupWord("   ", "en")).rejects.toThrow("must not be empty")
      await expect(service.importDictionaryPack("en", "   ")).rejects.toThrow("must not be empty")
    })
  })

  describe("2. Vocab CRUD, dictionary auto-fill, anchoring, dedupe, and revival", () => {
    it("auto-fills phonetic & dictSummary, anchors disambiguated quotes via articleText, and tracks DB mutations", async () => {
      await installSampleEnglishDict()

      // "run" appears 3 times in entry-rss-1; omitting offsets uses sentence context to anchor the exact 2nd match!
      const result = await service.saveWord({
        term: "  Running,  ",
        lang: "en",
        context: {
          entryId: "entry-rss-1",
          source: "rss",
          sentence: "She decided to run a marathon in autumn.",
          translation: "她决定在秋天跑一场马拉松。",
          quote: "run",
        },
      })

      expect(runTrackedOperation).toHaveBeenCalledTimes(1)
      expect(result.created).toBe(true)
      expect(result.item.term).toBe("Running")
      expect(result.item.lemma).toBe("run")
      expect(result.item.phonetic).toBe("rʌn")
      expect(result.item.dictSummary).toBe("v. 跑；运行\nn. 奔跑")
      expect(result.context).not.toBeNull()
      expect(result.context?.articleTitle).toBe("AI Flywheels at Scale")
      expect(result.context?.articleUrl).toBe("https://stratechery.com/flywheels")
      expect(result.context?.feedId).toBe("feed-rss")
      expect(result.context?.startOffset).toBeGreaterThan(25)
      expect(result.context?.endOffset).toBe((result.context?.startOffset ?? 0) + 3)
      expect(result.context?.prefix).toContain("She decided to")
      expect(result.context?.suffix).toContain("a marathon in autumn.")

      // Also verify readability source with inline/case-matched default quote
      const readabilitySave = await service.saveWord({
        term: "perceiving",
        lang: "en",
        context: {
          entryId: "entry-rss-1",
          source: "readability",
          sentence: "Perceiving subtle shifts in distribution builds a durable moat.",
        },
      })
      expect(readabilitySave.item.lemma).toBe("perceive")
      expect(readabilitySave.context?.quote).toBe("Perceiving")
      expect(readabilitySave.context?.startOffset).toBe(0)
      expect(readabilitySave.context?.endOffset).toBe(10)
    })

    it("never fails saveWord for X replies (cached or uncached) or translated blocks", async () => {
      await installSampleEnglishDict()

      // 1) Cached X reply: anchors into the exact matching reply (reply-2, NOT reply-1!)
      const cachedReplySave = await service.saveWord({
        term: "cook",
        lang: "en",
        context: {
          entryId: "entry-x-1",
          source: "x_reply",
          sentence: "I usually cook pasta while reading release notes.",
          quote: "cook",
        },
      })
      expect(cachedReplySave.created).toBe(true)
      expect(cachedReplySave.context?.startOffset).toBe(10)
      expect(cachedReplySave.context?.endOffset).toBe(14)
      expect(cachedReplySave.context?.prefix).toBe("I usually ")
      expect(cachedReplySave.context?.suffix).toBe(" pasta while reading release notes.")

      // 2) Uncached X reply: still succeeds gracefully without throwing
      const uncachedReplySave = await service.saveWord({
        term: "cook",
        lang: "en",
        context: {
          entryId: "entry-x-1",
          source: "x_reply",
          sentence: "Uncached reply saying let them cook right now!",
          quote: "cook",
        },
      })
      expect(uncachedReplySave.created).toBe(false)
      expect(uncachedReplySave.item.id).toBe(cachedReplySave.item.id)
      expect(uncachedReplySave.item.contexts).toHaveLength(2)
      expect(uncachedReplySave.context?.startOffset).toBeNull()
      expect(uncachedReplySave.context?.prefix).toContain("let them ")

      // 3) Persisted translated block in translations table: locates anchor in translated text
      // even when the same English word ("flywheel") also appears once in the original English HTML!
      const translatedBlockSave = await service.saveWord({
        term: "flywheel",
        lang: "en",
        context: {
          entryId: "entry-rss-1",
          source: "rss",
          sentence: "这个 flywheel 飞轮效应会随时间复利增长。",
          quote: "flywheel",
        },
      })
      expect(translatedBlockSave.created).toBe(true)
      expect(translatedBlockSave.context?.startOffset).not.toBeNull()
      expect(translatedBlockSave.context?.prefix).toContain("这个 ")
      expect(translatedBlockSave.context?.suffix).toContain(" 飞轮效应会随时间复利增长")

      // 4) Ephemeral/unpersisted translated text not present in DB HTML: still succeeds gracefully!
      const ephemeralTranslatedSave = await service.saveWord({
        term: "moat",
        lang: "en",
        context: {
          entryId: "entry-rss-1",
          source: "rss",
          sentence: "A brand-new ephemeral sentence not present in original RSS HTML.",
          translation: "原文 HTML 里不存在的临时译文句子。",
          quote: "moat",
          startOffset: 12,
          endOffset: 16,
        },
      })
      expect(ephemeralTranslatedSave.created).toBe(true)
      // Stale/non-matching offsets are cleared rather than saved inaccurately
      expect(ephemeralTranslatedSave.context?.startOffset).toBeNull()
      expect(ephemeralTranslatedSave.context?.endOffset).toBeNull()
      expect(ephemeralTranslatedSave.context?.sentence).toBe(
        "A brand-new ephemeral sentence not present in original RSS HTML.",
      )
    })

    it("preserves user-edited metadata on re-save, deduplicates contexts in addContext, and revives cleanly after delete", async () => {
      await installSampleEnglishDict()

      const first = await service.saveWord({
        term: "flywheel",
        lang: "en",
        context: {
          entryId: "entry-rss-1",
          source: "rss",
          sentence: "The flywheel compounds over time.",
        },
      })
      expect(first.created).toBe(true)

      await service.update(first.item.id, {
        dictSummary: "Custom summary for flywheel",
        aiNote: "Personal note",
        status: "learning",
      })

      // Re-saving inflected form from a 2nd article preserves headword, custom dictSummary & aiNote
      nowValue += 1000
      const second = await service.saveWord({
        term: "flywheels",
        lang: "en",
        context: {
          entryId: "entry-rss-2",
          source: "rss",
          sentence: "Teams building data flywheels win slowly and then all at once.",
        },
      })
      expect(second.created).toBe(false)
      expect(second.item.id).toBe(first.item.id)
      expect(second.item.term).toBe("flywheel")
      expect(second.item.dictSummary).toBe("Custom summary for flywheel")
      expect(second.item.aiNote).toBe("Personal note")
      expect(second.item.contexts).toHaveLength(2)

      // addContext deduplicates identical (entryId + sentence) even with extra whitespace or different quote/source
      const dupSameSentence = await service.addContext(first.item.id, {
        entryId: "entry-rss-2",
        source: "readability",
        sentence: "  Teams   building data flywheels win slowly and then all at once.  ",
        quote: "flywheel",
      })
      expect(dupSameSentence.id).toBe(second.context?.id)
      expect((await service.get(first.item.id))?.contexts).toHaveLength(2)

      // addContext attaches a genuinely distinct sentence from the same entry
      const distinctCtx = await service.addContext(first.item.id, {
        entryId: "entry-rss-2",
        source: "rss",
        sentence: "Another distinct sentence mentioning flywheels.",
        quote: "flywheels",
      })
      expect(distinctCtx.id).not.toBe(second.context?.id)
      expect((await service.get(first.item.id))?.contexts).toHaveLength(3)

      // Soft-delete cascades to contexts and hides item
      nowValue += 1000
      expect(await service.delete(first.item.id)).toBe(true)
      expect(await service.get(first.item.id)).toBeNull()
      expect(await service.delete(first.item.id)).toBe(false)

      // Saving again revives cleanly with fresh status & without resurrecting old soft-deleted contexts
      nowValue += 1000
      const revived = await service.saveWord({
        term: "flywheel",
        lang: "en",
        context: {
          entryId: "entry-rss-2",
          source: "rss",
          sentence: "Teams building data flywheels win slowly and then all at once.",
        },
      })
      expect(revived.created).toBe(true)
      expect(revived.item.id).toBe(first.item.id)
      expect(revived.item.status).toBe("new")
      expect(revived.item.aiNote).toBeNull()
      expect(revived.item.contexts).toHaveLength(1)
    })

    it("lists with filters (lang, status, sourceType, query) and cursor pagination, and validates update/query inputs", async () => {
      await installSampleEnglishDict()

      const w1 = await service.saveWord({
        term: "flywheel",
        lang: "en",
        context: {
          entryId: "entry-rss-1",
          source: "rss",
          sentence: "The flywheel compounds over time.",
        },
      })
      nowValue += 1000
      const w2 = await service.saveWord({
        term: "cook",
        lang: "en",
        status: "learning",
        context: {
          entryId: "entry-x-1",
          source: "x_reply",
          sentence: "Let them cook, this v2 launch looks wild!",
        },
      })
      nowValue += 1000
      await service.saveWord({
        term: "納得",
        lang: "ja",
        dictSummary: "理解，信服",
        status: "mastered",
        context: {
          entryId: "entry-rss-2",
          source: "rss",
          sentence: "その説明には納得した。",
        },
      })

      // Filter by sourceType
      const xOnly = await service.list({ sourceType: "x" })
      expect(xOnly.total).toBe(1)
      expect(xOnly.items[0]?.id).toBe(w2.item.id)

      const rssOnly = await service.list({ sourceType: "rss" })
      expect(rssOnly.total).toBe(2)

      // Filter by lang + status + search query
      const searchMatch = await service.list({ lang: "en", query: "wild" })
      expect(searchMatch.total).toBe(1)
      expect(searchMatch.items[0]?.term).toBe("cook")

      // Cursor pagination across all 3 items (limit=2)
      const page1 = await service.list({ limit: 2 })
      expect(page1.total).toBe(3)
      expect(page1.items).toHaveLength(2)
      expect(page1.hasMore).toBe(true)
      expect(page1.nextCursor).toBe("2")

      const page2 = await service.list({ limit: 2, cursor: page1.nextCursor })
      expect(page2.items).toHaveLength(1)
      expect(page2.hasMore).toBe(false)
      expect(page2.nextCursor).toBeNull()
      expect(page2.items[0]?.id).toBe(w1.item.id)

      // Input validations
      await expect(service.update(w1.item.id, { status: "bogus" as never })).rejects.toThrow(
        "Invalid vocab status",
      )
      await expect(service.update("non-existent", { status: "learning" })).rejects.toThrow(
        "Vocab item not found",
      )
      await expect(
        service.addContext("non-existent", { entryId: "e", sentence: "s" }),
      ).rejects.toThrow("Vocab item not found")
      await expect(service.list({ limit: 0 })).rejects.toThrow("page limit")
      await expect(service.list({ cursor: "not-a-number" })).rejects.toThrow("cursor")
      await expect(service.list({ sourceType: "invalid" as never })).rejects.toThrow("sourceType")
      await expect(
        service.saveWord({
          term: "moat",
          context: {
            entryId: "entry-rss-1",
            sentence: "Some sentence.",
            startOffset: 10,
            endOffset: 5,
          },
        }),
      ).rejects.toThrow("endOffset >= startOffset")
    })

    it("returns compact non-mastered items in listActiveForEcho (with and without lang filter)", async () => {
      await installSampleEnglishDict()

      await service.saveWord({
        term: "flywheel",
        lang: "en",
        status: "new",
        context: {
          entryId: "entry-rss-1",
          source: "rss",
          sentence: "The flywheel compounds over time.",
        },
      })
      nowValue += 1000
      await service.saveWord({
        term: "cook",
        lang: "en",
        status: "learning",
        aiNote: "Slang for doing great work",
        context: {
          entryId: "entry-x-1",
          source: "x_reply",
          sentence: "Let them cook, this v2 launch looks wild!",
        },
      })
      nowValue += 1000
      await service.saveWord({
        term: "moat",
        lang: "en",
        status: "mastered",
      })
      nowValue += 1000
      await service.saveWord({
        term: "納得",
        lang: "ja",
        status: "learning",
        dictSummary: "理解，信服",
      })

      const enEcho = await service.listActiveForEcho("en")
      expect(enEcho.map((item) => item.lemma)).toEqual(["cook", "flywheel"])
      expect(enEcho[0]).toMatchObject({
        lang: "en",
        term: "cook",
        lemma: "cook",
        aiNote: "Slang for doing great work",
        status: "learning",
      })
      expect(enEcho[0]?.contexts[0]).toMatchObject({
        entryId: "entry-x-1",
        articleTitle: "X Thread @dev",
        articleUrl: "https://x.com/dev/status/100",
      })
      // Compact shape omits heavy review fields
      expect("reviewState" in enEcho[0]!).toBe(false)

      const allEcho = await service.listActiveForEcho()
      expect(allEcho.map((item) => item.lemma)).toEqual(["納得", "cook", "flywheel"])
    })
  })

  describe("3. Spaced Repetition Review (FSRS)", () => {
    it("orders due items overdue-first, runs FSRS scheduling, persists state, and transitions mastery", async () => {
      await installSampleEnglishDict()

      const wNew = await service.saveWord({
        term: "flywheel",
        lang: "en",
        context: {
          entryId: "entry-rss-1",
          source: "rss",
          sentence: "The flywheel compounds over time.",
        },
      })
      const wOverdueEarly = await service.saveWord({ term: "run", lang: "en" })
      const wOverdueLate = await service.saveWord({ term: "cook", lang: "en" })
      const wFuture = await service.saveWord({ term: "moat", lang: "en" })

      // First review on wOverdueEarly (at T0 - 5 days, rating "hard" -> due in 1 day -> overdue by 4 days)
      await service.review(wOverdueEarly.item.id, "hard", { now: T0 - 5 * DAY_MS })
      // First review on wOverdueLate (at T0 - 2 days, rating "hard" -> due in 1 day -> overdue by 1 day)
      await service.review(wOverdueLate.item.id, "hard", { now: T0 - 2 * DAY_MS })
      // First review on wFuture (at T0, rating "good" -> due in 3 days -> not due at T0)
      await service.review(wFuture.item.id, "good", { now: T0 })

      const due = await service.listDueForReview({ lang: "en", now: T0 })
      expect(due.map((item) => item.id)).toEqual([
        wOverdueEarly.item.id,
        wOverdueLate.item.id,
        wNew.item.id,
      ])
      expect(due[2]?.contexts).toHaveLength(1)
      expect(due[2]?.schedulePreview.good.intervalDays).toBe(3)

      // Progress wNew through repeated "good" reviews until mastered
      runTrackedOperation.mockClear()
      let currentNow = T0
      let reviewed = await service.review(wNew.item.id, "good", { now: currentNow })
      expect(runTrackedOperation).toHaveBeenCalledTimes(1)
      expect(reviewed.item.status).toBe("learning")
      expect(reviewed.item.reviewCount).toBe(1)
      expect(reviewed.item.reviewState?.stability).toBe(3)
      expect(reviewed.item.reviewState?.lastRating).toBe("good")
      expect(reviewed.item.dueAt).toBe(reviewed.schedule.dueAt)
      expect(reviewed.item.lastReviewedAt).toBe(currentNow)
      expect(reviewed.schedulePreview.easy.stability).toBeGreaterThan(
        reviewed.schedulePreview.good.stability,
      )

      while (reviewed.item.status !== "mastered" && reviewed.item.reviewCount < 6) {
        currentNow = reviewed.item.dueAt!
        reviewed = await service.review(wNew.item.id, "good", { now: currentNow })
      }
      expect(reviewed.item.status).toBe("mastered")
      expect(reviewed.item.reviewState?.stability).toBeGreaterThanOrEqual(21)

      // Lapse demotes back to learning with 10-min relearn step
      const lapsed = await service.review(wNew.item.id, "again", { now: reviewed.item.dueAt! })
      expect(lapsed.item.status).toBe("learning")
      expect(lapsed.item.reviewState?.lapses).toBe(1)
      expect(lapsed.item.dueAt! - reviewed.item.dueAt!).toBe(10 * 60 * 1000)

      // Invalid ratings & unknown IDs fail cleanly
      await expect(service.review(wNew.item.id, "invalid" as never)).rejects.toThrow(RangeError)
      await expect(service.review("missing-id", "good")).rejects.toThrow("Vocab item not found")
    })
  })

  describe("4. AI Contextual Explanation & Export", () => {
    it("explains words in context, optionally appends/replaces aiNote under DB barrier, and fails fast on missing vocabId", async () => {
      // Without saveToVocabId: invokes AI, does not touch DB maintenance barrier
      const standalone = await service.explainInContext({
        term: "cook",
        sentence: "Let them cook, this v2 launch looks wild!",
        lang: "en",
      })
      expect(explainMock).toHaveBeenCalledWith(
        {
          term: "cook",
          sentence: "Let them cook, this v2 launch looks wild!",
          paragraph: undefined,
          lang: "en",
          targetLanguage: "zh-CN",
        },
        undefined,
      )
      expect(standalone.savedItem).toBeNull()
      expect(standalone.explanation.term).toBe("cook")
      expect(standalone.explanation.lang).toBe("en")
      expect(standalone.explanation.contextMeaning).toContain("大展身手")
      expect(runTrackedOperation).not.toHaveBeenCalled()

      // Missing saveToVocabId fails fast WITHOUT calling AI
      explainMock.mockClear()
      await expect(
        service.explainInContext({
          term: "cook",
          sentence: "Let them cook!",
          lang: "en",
          saveToVocabId: "does-not-exist",
        }),
      ).rejects.toThrow("Vocab item not found")
      expect(explainMock).not.toHaveBeenCalled()

      // Save to an existing vocab item: sets note, appends on new content, avoids duplicate, replaces on replace mode
      const saved = await service.saveWord({
        term: "cook",
        lang: "en",
        aiNote: "Initial manual note.",
      })
      runTrackedOperation.mockClear()

      const appended = await service.explainInContext({
        term: "cook",
        sentence: "Let them cook, this v2 launch looks wild!",
        lang: "en",
        saveToVocabId: saved.item.id,
      })
      expect(runTrackedOperation).toHaveBeenCalledTimes(1)
      expect(appended.savedItem?.aiNote).toContain("Initial manual note.")
      expect(appended.savedItem?.aiNote).toContain("\n\n---\n\n")
      expect(appended.savedItem?.aiNote).toContain("### 语境释义")

      // Repeating identical explanation in append mode does not duplicate text
      const idempotent = await service.explainInContext({
        term: "cook",
        sentence: "Let them cook, this v2 launch looks wild!",
        lang: "en",
        saveToVocabId: saved.item.id,
      })
      expect(idempotent.savedItem?.aiNote).toBe(appended.savedItem?.aiNote)

      // Replace mode overwrites existing aiNote cleanly
      const replaced = await service.explainInContext({
        term: "cook",
        sentence: "Let them cook, this v2 launch looks wild!",
        lang: "en",
        saveToVocabId: saved.item.id,
        saveNoteMode: "replace",
      })
      expect(replaced.savedItem?.aiNote).toBe(replaced.explanation.rawMarkdown)
    })

    it("exports matching vocab items with contexts and entry titles to Anki TSV and Markdown", async () => {
      await installSampleEnglishDict()

      await service.saveWord({
        term: "flywheel",
        lang: "en",
        status: "learning",
        aiNote: "Self-reinforcing positive feedback loop.",
        context: {
          entryId: "entry-rss-1",
          source: "rss",
          sentence: "The flywheel compounds over time.",
          translation: "飞轮效应会随时间复利增长。",
        },
      })
      await service.saveWord({
        term: "納得",
        lang: "ja",
        status: "mastered",
        dictSummary: "理解，信服",
        context: {
          entryId: "entry-rss-2",
          source: "rss",
          sentence: "その説明には納得した。",
        },
      })

      const tsv = await service.exportVocab({ format: "anki-tsv", lang: "en" })
      expect(tsv.filename).toBe("suhui-vocab-en-2026-12-19.tsv")
      expect(tsv.mimeType).toBe("text/tab-separated-values; charset=utf-8")
      expect(tsv.itemCount).toBe(1)
      expect(tsv.content).toContain("#separator:tab")
      expect(tsv.content).toContain("flywheel")
      expect(tsv.content).toContain("AI Flywheels at Scale (https://stratechery.com/flywheels)")
      expect(tsv.content).toContain("Self-reinforcing positive feedback loop.")
      expect(tsv.content).not.toContain("納得")

      const md = await service.exportVocab({ format: "markdown" })
      expect(md.filename).toBe("suhui-vocab-2026-12-19.md")
      expect(md.mimeType).toBe("text/markdown; charset=utf-8")
      expect(md.itemCount).toBe(2)
      expect(md.content).toContain("## Language: en")
      expect(md.content).toContain("## Language: ja")
      expect(md.content).toContain("[AI Flywheels at Scale](<https://stratechery.com/flywheels>)")
      expect(md.content).toContain("> The flywheel compounds over time.")
      expect(md.content).toContain("納得")

      const filteredMd = await service.exportVocab({
        format: "markdown",
        lang: "en",
        status: "learning",
      })
      expect(filteredMd.filename).toBe("suhui-vocab-en-learning-2026-12-19.md")
      expect(filteredMd.itemCount).toBe(1)

      const emptyExport = await service.exportVocab({ format: "markdown", lang: "fr" })
      expect(emptyExport.itemCount).toBe(0)
      expect(emptyExport.content).toContain("_No vocabulary entries._")

      await expect(service.exportVocab({ format: "csv" as never })).rejects.toThrow(
        "Unsupported vocab export format",
      )
    })

    it("exports singleton vocabApplicationService and supports clearing nullable fields via update", async () => {
      expect(vocabApplicationService).toBeInstanceOf(VocabApplicationService)

      const saved = await service.saveWord({
        term: "moat",
        lang: "en",
        phonetic: "məʊt",
        dictSummary: "n. 护城河",
        aiNote: "Temporary note",
      })
      expect(saved.context).toBeNull()

      const cleared = await service.update(saved.item.id, {
        aiNote: "   ",
        phonetic: null,
        status: "mastered",
      })
      expect(cleared.aiNote).toBeNull()
      expect(cleared.phonetic).toBeNull()
      expect(cleared.dictSummary).toBe("n. 护城河")
      expect(cleared.status).toBe("mastered")
    })
  })
})
