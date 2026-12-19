import type { FeedViewType } from "@suhui/constants"
import { isOnboardingFeedUrl } from "@suhui/store/constants/onboarding"
import { useFeedStore } from "@suhui/store/feed/store"
import { useSortedIdsByUnread } from "@suhui/store/unread/hooks"
import { sortByAlphabet } from "@suhui/utils/utils"
import { Fragment, memo, useCallback } from "react"

import { getPreferredTitle } from "~/store/feed/hooks"

import { useFeedListSortSelector } from "./atom"
import { FeedItemAutoHideUnread } from "./FeedItem"

type SortListProps = {
  ids: readonly string[]
  view: FeedViewType
  showCollapse: boolean
  ordered?: boolean
}

export const preserveUnreadSortedFeedIds = (ids: string[]) => ids.concat()

export const SortedFeedItems = memo((props: SortListProps) => {
  if (props.ordered) return <FeedRows {...props} />
  return <SortedFeedItemsLegacy {...props} />
})

const SortedFeedItemsLegacy = (props: SortListProps) => {
  const by = useFeedListSortSelector((s) => s.by)
  switch (by) {
    case "count": {
      return <SortByUnreadList {...props} />
    }
    case "alphabetical": {
      return <SortByAlphabeticalList {...props} />
    }

    default: {
      return <SortByUnreadList {...props} />
    }
  }
}

const FeedRows = ({ ids, showCollapse, view }: SortListProps) => (
  <Fragment>
    {ids.map((feedId) => (
      <FeedItemAutoHideUnread
        key={feedId}
        feedId={feedId}
        view={view}
        className={showCollapse ? "pl-6" : "pl-2.5"}
      />
    ))}
  </Fragment>
)

const SortByAlphabeticalList = (props: SortListProps) => {
  const { ids, showCollapse, view } = props
  const isDesc = useFeedListSortSelector((s) => s.order === "desc")
  const sortedFeedList = useFeedStore(
    useCallback(
      (state) => {
        // Separate onboarding feeds and regular feeds
        const onboardingFeeds: string[] = []
        const regularFeeds: string[] = []

        for (const id of ids) {
          const feed = state.feeds[id]
          if (feed && isOnboardingFeedUrl(feed.url)) {
            onboardingFeeds.push(id)
          } else {
            regularFeeds.push(id)
          }
        }

        // Sort each group
        const sortFeeds = (feedIds: string[]) => {
          const sorted = feedIds.sort((a, b) => {
            const feedTitleA = getPreferredTitle(state.feeds[a]) || ""
            const feedTitleB = getPreferredTitle(state.feeds[b]) || ""
            return sortByAlphabet(feedTitleA, feedTitleB)
          })
          // sortByAlphabet orders A to Z, which is ascending
          return isDesc ? sorted.reverse() : sorted
        }

        // Return onboarding feeds first, then regular feeds
        return [...sortFeeds(onboardingFeeds), ...sortFeeds(regularFeeds)]
      },
      [ids, isDesc],
    ),
  )
  return (
    <Fragment>
      {sortedFeedList.map((feedId) => (
        <FeedItemAutoHideUnread
          key={feedId}
          feedId={feedId}
          view={view}
          className={showCollapse ? "pl-6" : "pl-2.5"}
        />
      ))}
    </Fragment>
  )
}

const SortByUnreadList = ({ ids, showCollapse, view }: SortListProps) => {
  const isDesc = useFeedListSortSelector((s) => s.order === "desc")
  const sortByUnreadFeedList = useSortedIdsByUnread(ids.concat(), isDesc)
  const sortedList = preserveUnreadSortedFeedIds(sortByUnreadFeedList)

  return (
    <Fragment>
      {sortedList.map((feedId) => (
        <FeedItemAutoHideUnread
          key={feedId}
          feedId={feedId}
          view={view}
          className={showCollapse ? "pl-6" : "pl-2.5"}
        />
      ))}
    </Fragment>
  )
}
