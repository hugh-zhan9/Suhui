// Shared by all batches and manual retries for one article/language.
export const ARTICLE_TRANSLATION_CONCURRENCY = 5

export class TranslationRequestPool {
  private active = 0
  private waiters: Array<() => void> = []

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= ARTICLE_TRANSLATION_CONCURRENCY) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    } else {
      this.active += 1
    }
    try {
      return await operation()
    } finally {
      const next = this.waiters.shift()
      if (next) next()
      else this.active -= 1
    }
  }
}

const MAX_COALESCED_PARAGRAPHS = 8
const MAX_COALESCED_CHARACTERS = 1_800

export const groupParagraphs = <
  T extends {
    target: string
    batchIndex: number
    texts: string[]
    values?: string[]
  },
>(
  tasks: T[],
): T[][] => {
  const groups: T[][] = []
  let current: T[] = []
  let characters = 0
  let untranslated = 0
  for (const task of tasks) {
    const text = task.texts[0]!
    const needsBodyTranslation = task.target !== "title" && !task.values
    if (needsBodyTranslation) untranslated++
    if (
      !needsBodyTranslation ||
      untranslated <= 2 ||
      task.texts.length !== 1 ||
      text.length >= 1_200 ||
      /<\/?seg\b/i.test(text)
    ) {
      groups.push([task])
      current = []
      continue
    }
    if (
      !current.length ||
      current.at(-1)!.batchIndex + 1 !== task.batchIndex ||
      current.length >= MAX_COALESCED_PARAGRAPHS ||
      characters + text.length > MAX_COALESCED_CHARACTERS
    ) {
      current = []
      groups.push(current)
      characters = 0
    }
    current.push(task)
    characters += text.length
  }
  return groups
}
