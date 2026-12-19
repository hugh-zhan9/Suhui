/**
 * @see https://github.com/streamich/react-use/blob/master/src/factory/createHTMLMediaHook.ts
 */
import { noop } from "foxact/noop"
import * as React from "react"
import { useEffect, useRef } from "react"
import { useEventCallback } from "usehooks-ts"

import { useSetState } from "../useSetState"

function parseTimeRanges(ranges: TimeRanges) {
  const result: { start: number; end: number }[] = []

  for (let i = 0; i < ranges.length; i++) {
    result.push({
      start: ranges.start(i),
      end: ranges.end(i),
    })
  }

  return result
}
export interface HTMLMediaProps
  extends React.AudioHTMLAttributes<any>, React.VideoHTMLAttributes<any> {
  src: string
}

export interface HTMLMediaState {
  buffered: any[]
  duration: number
  paused: boolean
  muted: boolean
  time: number
  volume: number
  playing: boolean

  hasAudio: boolean
}

export interface HTMLMediaControls {
  play: () => Promise<void> | void
  pause: () => void
  mute: () => void
  unmute: () => void
  volume: (volume: number) => void
  seek: (time: number) => void
}

type MediaPropsWithRef<T> = HTMLMediaProps & {
  ref?: React.MutableRefObject<T | null>
}

const MIN_SILENCE_DETECTION_TIME_SEC = 0.5

export function detectHasAudio(target: HTMLMediaElement): boolean {
  if (typeof MediaStream !== "undefined" && target.srcObject instanceof MediaStream) {
    return target.srcObject.getAudioTracks().length > 0
  }

  if (
    Array.isArray(target.audioTracks) ||
    (target.audioTracks && typeof target.audioTracks.length === "number")
  ) {
    return target.audioTracks.length > 0
  }

  if (typeof target.mozHasAudio === "boolean") {
    return target.mozHasAudio
  }

  if (typeof target.webkitAudioDecodedByteCount === "number") {
    if (target.webkitAudioDecodedByteCount > 0) {
      return true
    }
    if (target.paused || target.muted || !(target.currentTime >= MIN_SILENCE_DETECTION_TIME_SEC)) {
      return true
    }
    return false
  }

  return true
}

export default function createHTMLMediaHook<T extends HTMLAudioElement | HTMLVideoElement>(
  tag: "audio" | "video",
) {
  return (elOrProps: HTMLMediaProps | React.ReactElement<HTMLMediaProps>) => {
    let element: React.ReactElement<MediaPropsWithRef<T>> | undefined
    let props: MediaPropsWithRef<T>

    if (React.isValidElement(elOrProps)) {
      element = elOrProps
      props = element.props
    } else {
      props = elOrProps
    }

    const [state, setState] = useSetState<HTMLMediaState>({
      buffered: [],
      time: 0,
      duration: 0,
      paused: true,
      muted: Boolean(props.muted),
      volume: 1,
      playing: false,
      hasAudio: true,
    })
    const getState = useEventCallback(() => state)
    const ref = useRef<T | null>(null)

    const wrapEvent = (userEvent: any, proxyEvent?: any) => (event: any) => {
      try {
        proxyEvent && proxyEvent(event)
      } finally {
        userEvent && userEvent(event)
      }
    }

    const syncHasAudio = (el: HTMLMediaElement) => {
      const nextHasAudio = detectHasAudio(el)
      if (nextHasAudio !== getState().hasAudio) {
        setState({ hasAudio: nextHasAudio })
      }
    }

    const onPlay = () => setState({ paused: false })
    const onPlaying = () => {
      const el = ref.current
      if (!el) {
        setState({ playing: true })
        return
      }
      const current = getState()
      const nextHasAudio = detectHasAudio(el)
      if (nextHasAudio !== current.hasAudio) {
        setState({ playing: true, hasAudio: nextHasAudio })
      } else if (!current.playing) {
        setState({ playing: true })
      }
    }
    const onWaiting = () => setState({ playing: false })
    const onPause = () => setState({ paused: true, playing: false })
    const onVolumeChange = () => {
      const el = ref.current
      if (!el) {
        return
      }
      const current = getState()
      if (el.muted !== current.muted || el.volume !== current.volume) {
        setState({
          muted: el.muted,
          volume: el.volume,
        })
      }
    }
    const onDurationChange = () => {
      const el = ref.current
      if (!el) {
        return
      }
      const { duration, buffered } = el
      setState({
        duration,
        buffered: parseTimeRanges(buffered),
      })
    }
    const onTimeUpdate = () => {
      const el = ref.current
      if (!el) {
        return
      }
      const current = getState()
      const nextHasAudio = detectHasAudio(el)
      if (nextHasAudio !== current.hasAudio) {
        setState({ time: el.currentTime, hasAudio: nextHasAudio })
      } else if (el.currentTime !== current.time) {
        setState({ time: el.currentTime })
      }
    }
    const onProgress = () => {
      const el = ref.current
      if (!el) {
        return
      }
      setState({ buffered: parseTimeRanges(el.buffered) })
    }
    const onCanPlay = (e: React.SyntheticEvent<T>) => {
      syncHasAudio(e.currentTarget)
    }

    if (element) {
      element = React.cloneElement(element, {
        controls: false,
        ...props,
        ref,
        onPlay: wrapEvent(props.onPlay, onPlay),
        onPlaying: wrapEvent(props.onPlaying, onPlaying),
        onWaiting: wrapEvent(props.onWaiting, onWaiting),
        onPause: wrapEvent(props.onPause, onPause),
        onVolumeChange: wrapEvent(props.onVolumeChange, onVolumeChange),
        onDurationChange: wrapEvent(props.onDurationChange, onDurationChange),
        onTimeUpdate: wrapEvent(props.onTimeUpdate, onTimeUpdate),
        onProgress: wrapEvent(props.onProgress, onProgress),
        onCanPlay: wrapEvent(props.onCanPlay, onCanPlay),
      })
    } else {
      element = React.createElement(tag, {
        controls: false,
        ...props,
        ref,
        onPlay: wrapEvent(props.onPlay, onPlay),
        onPlaying: wrapEvent(props.onPlaying, onPlaying),
        onWaiting: wrapEvent(props.onWaiting, onWaiting),
        onPause: wrapEvent(props.onPause, onPause),
        onVolumeChange: wrapEvent(props.onVolumeChange, onVolumeChange),
        onDurationChange: wrapEvent(props.onDurationChange, onDurationChange),
        onTimeUpdate: wrapEvent(props.onTimeUpdate, onTimeUpdate),
        onProgress: wrapEvent(props.onProgress, onProgress),
        onCanPlay: wrapEvent(props.onCanPlay, onCanPlay),
      } as any) // TODO: fix this typing.
    }

    // Some browsers return `Promise` on `.play()` and may throw errors
    // if one tries to execute another `.play()` or `.pause()` while that
    // promise is resolving. So we prevent that with this lock.
    // See: https://bugs.chromium.org/p/chromium/issues/detail?id=593273
    let lockPlay = false

    const controls = React.useState(() => ({
      play: () => {
        const el = ref.current
        if (!el) {
          return
        }

        if (!lockPlay) {
          const playResult = el.play()
          const promise =
            playResult && typeof playResult.catch === "function"
              ? playResult.catch(noop)
              : playResult
          const isPromise = typeof promise === "object" && promise !== null

          if (isPromise) {
            lockPlay = true
            const resetLock = () => {
              lockPlay = false
            }
            promise.then(resetLock, resetLock)
          }

          return promise
        }
        return
      },
      pause: () => {
        const el = ref.current
        if (el && !lockPlay) {
          return el.pause()
        }
      },
      seek: (time: number) => {
        const state = getState()
        const el = ref.current
        if (!el || state.duration === undefined) {
          return
        }
        time = Math.min(state.duration, Math.max(0, time))
        el.currentTime = time
      },
      volume: (volume: number) => {
        const el = ref.current
        if (!el) {
          return
        }
        volume = Math.min(1, Math.max(0, volume))
        el.volume = volume
        setState({ volume })
      },
      mute: () => {
        const el = ref.current
        if (!el) {
          return
        }
        el.muted = true
        if (!getState().muted) {
          setState({ muted: true })
        }
      },
      unmute: () => {
        const el = ref.current
        if (!el) {
          return
        }
        el.muted = false
        if (getState().muted) {
          setState({ muted: false })
        }
      },
    }))[0]

    useEffect(() => {
      const el = ref.current!

      if (!el) {
        if (import.meta.env.DEV) {
          if (tag === "audio") {
            console.error(
              "useAudio() ref to <audio> element is empty at mount. " +
                "It seem you have not rendered the audio element, which it " +
                "returns as the first argument const [audio] = useAudio(...).",
            )
          } else if (tag === "video") {
            console.error(
              "useVideo() ref to <video> element is empty at mount. " +
                "It seem you have not rendered the video element, which it " +
                "returns as the first argument const [video] = useVideo(...).",
            )
          }
        }
        return
      }

      const current = getState()
      if (
        el.volume !== current.volume ||
        el.muted !== current.muted ||
        el.paused !== current.paused ||
        !current.hasAudio
      ) {
        setState({
          volume: el.volume,
          muted: el.muted,
          paused: el.paused,
          hasAudio: true,
        })
      }

      // Start media, if autoPlay requested.
      if (props.autoPlay && el.paused) {
        controls.play()
      }
    }, [props.src])

    return [element, state, controls, ref] as const
  }
}

declare global {
  interface HTMLMediaElement {
    mozHasAudio?: boolean
    audioTracks?: { length: number }
    /*
     * @see https://newbedev.com/html5-video-how-to-detect-when-there-is-no-audio-track
     */
    webkitAudioDecodedByteCount?: number
  }
}
