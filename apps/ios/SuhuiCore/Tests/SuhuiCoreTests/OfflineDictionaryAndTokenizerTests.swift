import Foundation
import SQLite3
import XCTest
@testable import SuhuiCore

final class OfflineDictionaryAndTokenizerTests: XCTestCase {
    private let sampleEcdictCSV = [
        "\u{FEFF}word,phonetic,definition,translation,pos,collins,oxford,tag,bnc,frq,exchange,detail,audio",
        #"run,rʌn,"v. move fast\n""sprint""",v. 跑\n经营,v:80/n:20,5,1,zk gk cet4,300,250,p:ran/d:run/i:running/3:runs,,"#,
        "ran,ræn,past tense of run,v. 跑(run的过去式),,0,0,,0,0,0:run/1:p,,",
        #"flywheel,'flaɪwi:l,"a heavy wheel, used to stabilize",n. 飞轮,n:100,1,0,toefl,12000,14000,s:flywheels,,"#,
        "easy,'i:zi,not difficult,adj. 容易的,a:100,5,1,zk gk,400,350,r:easier/t:easiest,,",
        #"perceive,pə'si:v,become aware of,vt. 察觉\n理解,v:100,3,1,cet4 cet6,3200,2900,d:perceived/p:perceived/3:perceives/i:perceiving,,"#,
        "stop,stɒp,come to an end,v. 停止,v:90/n:10,5,1,zk gk,500,450,,,",
        "child,tʃaɪld,a young human,n. 孩子,n:100,5,1,zk gk,200,180,,,",
        "long-time,'lɒŋtaɪm,existing for a long time,adj. 长期的,a:100,2,0,cet6,18000,15000,,,",
        "run out,,have none left,用完; 耗尽,,0,0,cet4,0,0,,,",
        "obscureword,,rare term,生僻词,,0,0,,0,0,,,",
    ].joined(separator: "\r\n")

    func testCSVImportLookupCascadePerformanceAndRemoval() async throws {
        let temp = try TempDirectory()
        let store = OfflineDictionaryStore(dictionariesDirectory: temp.url)

        let before = try await store.packStatus(lang: "en")
        XCTAssertEqual(before.state, .notInstalled)
        XCTAssertFalse(before.installed)
        let missingLookup = try await store.lookup("run")
        XCTAssertNil(missingLookup)

        let status = try await store.importCSVData(Data(sampleEcdictCSV.utf8), lang: "en", filterCore: true)
        XCTAssertEqual(status.state, .installed)
        XCTAssertTrue(status.installed)
        XCTAssertEqual(status.lang, "en")
        // `obscureword` and `ran` (no oxford/collins/tag/frq/bnc) filtered out by core filter,
        // while `ran` -> `run` lemma mapping is still preserved in `lemmas` table!
        XCTAssertEqual(status.entryCount, 8)
        XCTAssertGreaterThan(status.fileSizeBytes ?? 0, 0)

        // 1. Exact match (with CSV quote & \n escape decoding)
        let runOpt = try await store.lookup("run")
        let run = try XCTUnwrap(runOpt)
        XCTAssertEqual(run.word, "run")
        XCTAssertEqual(run.lemma, "run")
        XCTAssertEqual(run.matchedBy, .exact)
        XCTAssertEqual(run.phonetic, "rʌn")
        XCTAssertEqual(run.definition, "v. move fast\n\"sprint\"")
        XCTAssertEqual(run.translation, "v. 跑\n经营")
        XCTAssertEqual(run.collins, 5)
        XCTAssertTrue(run.oxford)

        // 2. Lowercase / case-insensitive match
        let upperRunOpt = try await store.lookup("  RUN  ")
        let upperRun = try XCTUnwrap(upperRunOpt)
        XCTAssertEqual(upperRun.word, "run")
        XCTAssertEqual(upperRun.matchedBy, .lowercase)

        // 3. Authoritative `lemmas` table lookup (`ran` was filtered from `entries` but kept in `lemmas`)
        let ranOpt = try await store.lookup("ran")
        let ran = try XCTUnwrap(ranOpt)
        XCTAssertEqual(ran.word, "run")
        XCTAssertEqual(ran.lemma, "run")
        XCTAssertEqual(ran.matchedBy, .lemmaTable)

        // Possessive + lemma table
        let flywheelPossessiveOpt = try await store.lookup("flywheel’s")
        let flywheelPossessive = try XCTUnwrap(flywheelPossessiveOpt)
        XCTAssertEqual(flywheelPossessive.word, "flywheel")
        XCTAssertEqual(flywheelPossessive.lemma, "flywheel")

        // Inflected forms via lemma table & rule lemmatizer
        let flywheelsOpt = try await store.lookup("flywheels")
        let flywheels = try XCTUnwrap(flywheelsOpt)
        XCTAssertEqual(flywheels.word, "flywheel")
        let easierOpt = try await store.lookup("easier")
        let easier = try XCTUnwrap(easierOpt)
        XCTAssertEqual(easier.word, "easy")
        let perceivingOpt = try await store.lookup("perceiving")
        let perceiving = try XCTUnwrap(perceivingOpt)
        XCTAssertEqual(perceiving.word, "perceive")

        // Rule lemmatizer fallback (not in `exchange` column of sample CSV!)
        let stoppedOpt = try await store.lookup("stopped")
        let stopped = try XCTUnwrap(stoppedOpt)
        XCTAssertEqual(stopped.word, "stop")
        XCTAssertEqual(stopped.matchedBy, .ruleLemmatizer)
        let childrenOpt = try await store.lookup("children")
        let children = try XCTUnwrap(childrenOpt)
        XCTAssertEqual(children.word, "child")
        XCTAssertEqual(children.matchedBy, .ruleLemmatizer)
        let ranOutOpt = try await store.lookup("ran out")
        let ranOut = try XCTUnwrap(ranOutOpt)
        XCTAssertEqual(ranOut.word, "run out")
        XCTAssertEqual(ranOut.matchedBy, .ruleLemmatizer)

        // 5. Strip-word (`sw`) fallback for hyphen/space variants
        let longTimeOpt = try await store.lookup("long time")
        let longTime = try XCTUnwrap(longTimeOpt)
        XCTAssertEqual(longTime.word, "long-time")
        XCTAssertEqual(longTime.matchedBy, .sw)

        // Non-core word excluded when filterCore == true
        let obscure = try await store.lookup("obscureword")
        XCTAssertNil(obscure)

        // Sub-millisecond cached lookup speed check (100 lookups)
        let start = CFAbsoluteTimeGetCurrent()
        for _ in 0..<100 {
            _ = try await store.lookup("perceiving")
        }
        let elapsedMs = (CFAbsoluteTimeGetCurrent() - start) * 1_000.0
        XCTAssertLessThan(elapsedMs / 100.0, 2.0, "Expected fast read-only SQLite lookup")

        // listPacks & removePack
        let packs = try await store.listPacks()
        XCTAssertEqual(packs.map(\.lang), ["en"])
        let removed = try await store.removePack(lang: "en")
        XCTAssertTrue(removed)
        let afterRemove = try await store.packStatus(lang: "en")
        XCTAssertEqual(afterRemove.state, .notInstalled)
        XCTAssertFalse(afterRemove.installed)
    }

    func testPrebuiltSQLiteAndStardictImportAndAtomicDownload() async throws {
        let temp = try TempDirectory()
        // Build an official ECDICT-style `stardict` SQLite file
        let stardictURL = temp.url.appending(path: "stardict-source.sqlite")
        var rawDB: OpaquePointer?
        XCTAssertEqual(sqlite3_open(stardictURL.path, &rawDB), SQLITE_OK)
        let createSQL = """
        CREATE TABLE stardict (
            word TEXT PRIMARY KEY,
            phonetic TEXT,
            definition TEXT,
            translation TEXT,
            pos TEXT,
            collins INTEGER,
            oxford INTEGER,
            tag TEXT,
            bnc INTEGER,
            frq INTEGER,
            exchange TEXT
        );
        INSERT INTO stardict VALUES (
            'serendipity', 'ˌserənˈdɪpəti', 'finding good things by chance', 'n. 意外发现珍奇事物的本领',
            'n:100', 2, 0, 'gre', 25000, 22000, 's:serendipities'
        );
        """
        XCTAssertEqual(sqlite3_exec(rawDB, createSQL, nil, nil, nil), SQLITE_OK)
        sqlite3_close(rawDB)

        let dictDir = temp.url.appending(path: "dicts")
        let progressLog = Locked([Double]())
        let csvData = sampleEcdictCSV
        let failDownload = Locked(false)
        let http = mockHTTP { request in
            if failDownload.withValue({ $0 }) {
                return (503, "Service Unavailable")
            }
            XCTAssertEqual(request.url?.path, "/ecdict.csv")
            return (200, csvData)
        }

        let store = OfflineDictionaryStore(dictionariesDirectory: dictDir, session: http.session)
        let imported = try await store.importLocalPack(from: stardictURL, lang: "en", filterCore: false)
        XCTAssertTrue(imported.installed)
        XCTAssertEqual(imported.entryCount, 1)
        let foundOpt = try await store.lookup("serendipities")
        let found = try XCTUnwrap(foundOpt)
        XCTAssertEqual(found.word, "serendipity")

        // Failed download must NOT corrupt or remove the already-installed pack or leave .tmp behind
        failDownload.withValue { $0 = true }
        do {
            _ = try await store.downloadPack(lang: "en", from: http.url.appending(path: "ecdict.csv"))
            XCTFail("Expected HTTP 503 error")
        } catch let error as OfflineDictionaryError {
            XCTAssertEqual(error, .httpError(statusCode: 503))
        }
        let stillIntactOpt = try await store.lookup("serendipity")
        let stillIntact = try XCTUnwrap(stillIntactOpt)
        XCTAssertEqual(stillIntact.word, "serendipity")
        let remainingTmp = try FileManager.default.contentsOfDirectory(atPath: dictDir.path)
            .filter { $0.hasSuffix(".tmp") }
        XCTAssertTrue(remainingTmp.isEmpty)

        // Successful download atomically replaces the existing pack
        failDownload.withValue { $0 = false }
        let downloaded = try await store.downloadPack(
            lang: "en",
            from: http.url.appending(path: "ecdict.csv"),
            filterCore: false,
            onProgress: { value in progressLog.withValue { $0.append(value) } }
        )
        XCTAssertTrue(downloaded.installed)
        XCTAssertEqual(downloaded.entryCount, 10)
        XCTAssertEqual(progressLog.withValue { $0.last }, 1.0)
        let replacedRunOpt = try await store.lookup("run")
        let replacedRun = try XCTUnwrap(replacedRunOpt)
        XCTAssertEqual(replacedRun.word, "run")
        let oldWord = try await store.lookup("serendipity")
        XCTAssertNil(oldWord)

        // Path traversal lang codes rejected
        for badLang in ["../etc", "en/us", "123", "a"] {
            do {
                _ = try await store.packStatus(lang: badLang)
                XCTFail("Expected invalidLanguageCode for \(badLang)")
            } catch let error as OfflineDictionaryError {
                XCTAssertEqual(error, .invalidLanguageCode(badLang))
            }
        }

        // Cross-platform prebuilt Suhui SQLite (`entries` + `lemmas` + `meta`) round-trip import
        let builtPackURL = try await store.packFileURL(lang: "en")
        let secondStore = OfflineDictionaryStore(dictionariesDirectory: temp.url.appending(path: "second-dicts"))
        let copiedStatus = try await secondStore.importSQLite(from: builtPackURL, lang: "en", filterCore: false)
        XCTAssertTrue(copiedStatus.installed)
        XCTAssertEqual(copiedStatus.entryCount, 10)
        let copiedRanOpt = try await secondStore.lookup("ran")
        let copiedRan = try XCTUnwrap(copiedRanOpt)
        XCTAssertEqual(copiedRan.lemma, "run")
    }

    func testEnglishTokenizerAndVocabEchoSpans() {
        let tokenizer = EnglishTokenizer.shared
        XCTAssertEqual(tokenizer.normalize("  “Flywheel’s”!! "), "flywheel's")
        XCTAssertEqual(tokenizer.expandContractions("couldn't"), ["could", "not"])
        XCTAssertEqual(tokenizer.expandContractions("we've"), ["we", "have"])
        XCTAssertEqual(tokenizer.lemmatize("ran"), "run")
        XCTAssertEqual(tokenizer.lemmatize("easier"), "easy")
        XCTAssertEqual(tokenizer.lemmatize("flywheels"), "flywheel")
        XCTAssertEqual(tokenizer.lemmatize("perceiving"), "perceive")
        XCTAssertEqual(tokenizer.lemmatize("children"), "child")
        XCTAssertEqual(tokenizer.lemmatize("ran out"), "run out")

        let text = "🚀 They ran out of time, and the flywheel's momentum made it easier. Don't run. Out there!"
        let items = [
            VocabItem(id: "v-run", lang: "en", term: "run", lemma: "run", status: .learning, createdAt: 1, updatedAt: 1),
            VocabItem(id: "v-run-out", lang: "en", term: "run out", lemma: "run out", status: .new, createdAt: 1, updatedAt: 1),
            VocabItem(id: "v-flywheel", lang: "en", term: "flywheel", lemma: "flywheel", status: .learning, createdAt: 1, updatedAt: 1),
            VocabItem(id: "v-easy", lang: "en", term: "easy", lemma: "easy", status: .new, createdAt: 1, updatedAt: 1),
            VocabItem(id: "v-mastered", lang: "en", term: "time", lemma: "time", status: .mastered, createdAt: 1, updatedAt: 1),
            VocabItem(id: "v-deleted", lang: "en", term: "momentum", lemma: "momentum", status: .learning, createdAt: 1, updatedAt: 1, deletedAt: 2),
            VocabItem(id: "v-ja", lang: "ja", term: "they", lemma: "they", status: .new, createdAt: 1, updatedAt: 1),
        ]

        let matches = tokenizer.findVocabEchoSpans(in: text, vocabItems: items)
        XCTAssertEqual(matches.map(\.vocabId), ["v-run-out", "v-flywheel", "v-easy", "v-run"])
        XCTAssertEqual(matches.map(\.matchedText), ["ran out", "flywheel's", "easier", "run"])

        // Verify UTF-16 offsets align accurately after 2-unit emoji 🚀
        let nsText = text as NSString
        for match in matches {
            let sliced = nsText.substring(with: NSRange(location: match.utf16Start, length: match.utf16End - match.utf16Start))
            XCTAssertEqual(sliced, match.matchedText)
            XCTAssertEqual(String(text[match.range]), match.matchedText)
        }
    }

    func testFSRSReviewSchedulerAndExporters() throws {
        let now: Int64 = 1_800_000_000_000
        let day = FSRSReviewScheduler.dayMilliseconds

        // Retrievability at elapsed == stability is exactly 0.9
        XCTAssertEqual(FSRSReviewScheduler.computeRetrievability(elapsedDays: 5, stabilityDays: 5), 0.9, accuracy: 1e-9)
        XCTAssertEqual(try FSRSReviewScheduler.computeIntervalDays(stabilityDays: 5), 5.0, accuracy: 1e-9)
        XCTAssertThrowsError(try FSRSReviewScheduler.computeIntervalDays(stabilityDays: 5, requestRetention: 1.0))

        let fresh = VocabItem(
            id: "v1", lang: "en", term: "flywheel", lemma: "flywheel",
            phonetic: "ˈflaɪwiːl", dictSummary: "n. 飞轮\n<script>alert(1)</script>",
            aiNote: "Compounding loop\twith momentum",
            status: .new, createdAt: now, updatedAt: now
        )
        XCTAssertTrue(FSRSReviewScheduler.isDue(fresh, now: now))

        // Preview all 4 ratings on first review
        let preview = try FSRSReviewScheduler.preview(item: fresh, now: now)
        XCTAssertEqual(preview[.again]?.dueAt, now + FSRSReviewScheduler.relearnStepMilliseconds)
        XCTAssertEqual(preview[.again]?.reviewState.lapses, 1)
        XCTAssertEqual(preview[.again]?.status, .learning)
        XCTAssertEqual(preview[.hard]?.reviewState.stability, 1.0)
        XCTAssertEqual(preview[.good]?.reviewState.stability, 3.0)
        XCTAssertEqual(preview[.easy]?.reviewState.stability, 7.0)
        XCTAssertEqual(preview[.easy]?.status, .learning) // first review never skips straight to mastered

        // Progress through reviews -> mastered
        var current = fresh
        var clock = now
        for _ in 0..<3 {
            let result = try FSRSReviewScheduler.schedule(item: current, rating: .easy, now: clock)
            current = FSRSReviewScheduler.applying(result, to: current)
            clock = result.dueAt
        }
        XCTAssertEqual(current.status, .mastered)
        XCTAssertFalse(FSRSReviewScheduler.isDue(current, now: clock + day * 100))

        // Lapse resets mastered back to learning and increments lapses
        let lapsed = try FSRSReviewScheduler.schedule(item: current, rating: .again, now: clock)
        XCTAssertEqual(lapsed.status, .learning)
        XCTAssertEqual(lapsed.reviewState.lapses, 1)
        XCTAssertEqual(lapsed.dueAt, clock + FSRSReviewScheduler.relearnStepMilliseconds)
        XCTAssertLessThan(lapsed.reviewState.stability, current.reviewState!.stability)

        // Anki TSV & Markdown Export
        let exportedItem = VocabItemWithContexts(
            item: current,
            contexts: [
                VocabContextWithEntry(
                    context: VocabContext(
                        id: "c1", vocabId: "v1", entryId: "e1", source: .rss,
                        sentence: "The flywheel spins faster & faster.",
                        translation: "飞轮转得越来越快。",
                        quote: "flywheel", createdAt: now, updatedAt: now
                    ),
                    articleId: "e1",
                    articleTitle: "Growth [Essays]",
                    articleUrl: "https://example.com/growth"
                ),
                VocabContextWithEntry(
                    context: VocabContext(
                        id: "c2", vocabId: "v1", entryId: "e2", source: .xReply,
                        sentence: "Beware of fake links.",
                        quote: "flywheel", createdAt: now, updatedAt: now
                    ),
                    articleId: "e2",
                    articleTitle: "Untrusted",
                    articleUrl: "javascript:alert(1)"
                ),
            ]
        )

        let tsv = VocabExporter.exportToAnkiTSV([exportedItem])
        let tsvLines = tsv.split(separator: "\n", omittingEmptySubsequences: false)
        XCTAssertEqual(tsvLines[0], "#separator:tab")
        XCTAssertEqual(tsvLines[1], "#html:true")
        XCTAssertEqual(tsvLines[3], "#tags column:7")
        let columns = tsvLines[4].split(separator: "\t", omittingEmptySubsequences: false)
        XCTAssertEqual(columns.count, 7)
        XCTAssertEqual(columns[0], "flywheel")
        XCTAssertEqual(columns[1], "/ˈflaɪwiːl/")
        XCTAssertTrue(columns[2].contains("&lt;script&gt;alert(1)&lt;/script&gt;"))
        XCTAssertTrue(columns[2].contains("<br>"))
        XCTAssertTrue(columns[3].contains("<b>flywheel</b>"))
        XCTAssertTrue(columns[3].contains("&amp;"))
        XCTAssertTrue(columns[3].contains("<i>飞轮转得越来越快。</i>"))
        XCTAssertFalse(columns[4].contains("\t"))
        XCTAssertEqual(columns[6], "suhui lang::en status::mastered")

        let md = VocabExporter.exportToMarkdown([exportedItem], groupBy: .lang)
        XCTAssertTrue(md.contains("# Suhui Vocabulary Notebook"))
        XCTAssertTrue(md.contains("## Language: en"))
        XCTAssertTrue(md.contains("### flywheel `/ˈflaɪwiːl/`"))
        XCTAssertTrue(md.contains("[Growth \\[Essays\\]](<https://example.com/growth>)"))
        XCTAssertFalse(md.contains("javascript:alert"))
        XCTAssertTrue(md.contains("> The flywheel spins faster & faster."))
        XCTAssertTrue(md.contains("**AI Note**"))
    }
}
