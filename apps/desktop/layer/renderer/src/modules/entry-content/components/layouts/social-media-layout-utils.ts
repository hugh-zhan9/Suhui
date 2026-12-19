export const shouldDisableInlineMediaInSocialLayout = ({
  noMedia,
  mediaCount,
  isXArticle = false,
}: {
  noMedia: boolean
  mediaCount: number
  isXArticle?: boolean
}) => {
  if (noMedia) return true
  if (isXArticle) return false
  return mediaCount > 0
}
