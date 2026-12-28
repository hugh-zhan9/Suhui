// @vitest-environment happy-dom

import type { HTMLMediaState } from "@suhui/hooks"
import { useVideo } from "@suhui/hooks"
import { act } from "react"
import type { Root } from "react-dom/client"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { VideoPlayerRef } from "./VideoPlayer"
import { VideoPlayer } from "./VideoPlayer"

const electronState = vi.hoisted(() => ({
  inElectron: true,
  downloadSpy: vi.fn(),
  toastErrorSpy: vi.fn(),
}))

vi.mock("@suhui/shared/constants", () => ({
  get IN_ELECTRON() {
    return electronState.inElectron
  },
}))

vi.mock("~/lib/client", () => ({
  ipcServices: {
    app: {
      download: (...args: unknown[]) => electronState.downloadSpy(...args),
    },
  },
}))

vi.mock("~/lib/toast", () => ({
  toast: {
    error: (...args: unknown[]) => electronState.toastErrorSpy(...args),
  },
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock("react-hotkeys-hook", () => ({
  useHotkeys: vi.fn(),
}))

vi.mock("@suhui/components/ui/button/index.js", () => ({
  ActionButton: ({ children, tooltip, onClick, className, "aria-label": ariaLabel }: any) => (
    <div>
      <button
        type="button"
        className={className}
        aria-label={ariaLabel ?? (typeof tooltip === "string" ? tooltip : undefined)}
        onClick={onClick}
      >
        {children}
      </button>
      {typeof tooltip !== "string" ? tooltip : null}
    </div>
  ),
  MotionButtonBase: ({ children, onClick, className, type = "button", ...rest }: any) => (
    <button type={type} className={className} onClick={onClick} {...rest}>
      {children}
    </button>
  ),
}))

vi.mock("motion/react", () => ({
  m: {
    div: ({ children, ...props }: any) => {
      const {
        drag,
        dragListener,
        dragControls,
        dragElastic,
        dragMomentum,
        dragConstraints,
        ...dom
      } = props
      return <div {...dom}>{children}</div>
    },
  },
  useDragControls: () => ({ start: vi.fn() }),
  useSpring: () => ({ jump: vi.fn(), set: vi.fn() }),
}))

vi.mock("@radix-ui/react-slider", () => ({
  Root: ({ children, onValueChange, orientation, value }: any) => (
    <div
      data-testid={orientation === "vertical" ? "volume-slider" : "slider-root"}
      data-value={String(value?.[0] ?? "")}
      onClick={() => onValueChange?.([0.4])}
    >
      {children}
    </div>
  ),
  Track: ({ children, ...props }: any) => <div {...props}>{children}</div>,
  Range: (props: any) => <div {...props} />,
  Thumb: (props: any) => <div {...props} />,
}))

vi.mock("~/atoms/player", () => ({
  AudioPlayer: {
    get: () => ({ status: "paused" }),
    pause: vi.fn(),
    play: vi.fn(),
  },
}))

vi.mock("~/components/common/Focusable", () => ({
  Focusable: ({ children, ref, className }: any) => (
    <div ref={ref} className={className}>
      {children}
    </div>
  ),
}))

vi.mock("~/components/ux/transition/icon", () => ({
  IconScaleTransition: ({ icon1, icon2, status }: any) => (
    <i
      data-testid="icon-scale-transition"
      data-status={status}
      data-icon1={icon1}
      data-icon2={icon2}
    />
  ),
}))

function defineMediaProp<K extends string>(el: HTMLMediaElement, key: K, value: unknown) {
  Object.defineProperty(el, key, {
    configurable: true,
    writable: true,
    value,
  })
}

describe("useVideo (createHTMLMediaHook) hasAudio detection", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    vi.restoreAllMocks()
  })

  it("initializes hasAudio=true and avoids Chromium webkitAudioDecodedByteCount===0 false-negative until unmuted playback passes 0.5s", async () => {
    let latestState!: HTMLMediaState
    let latestControls!: ReturnType<typeof useVideo>[2]
    let renderCount = 0

    const Harness = ({ src, muted }: { src: string; muted?: boolean }) => {
      renderCount += 1
      const [element, state, controls] = useVideo({ src, muted })
      latestState = state
      latestControls = controls
      return <div>{element}</div>
    }

    await act(async () => root.render(<Harness src="https://example.com/a.mp4" muted={false} />))

    const video = container.querySelector("video") as HTMLVideoElement
    expect(video).not.toBeNull()
    expect(latestState.hasAudio).toBe(true)

    // Chromium fires canplay before any audio bytes are decoded
    defineMediaProp(video, "webkitAudioDecodedByteCount", 0)
    defineMediaProp(video, "paused", true)
    defineMediaProp(video, "currentTime", 0)
    video.muted = false

    const rendersBeforeCanPlay = renderCount
    await act(async () => {
      video.dispatchEvent(new Event("canplay"))
    })
    expect(latestState.hasAudio).toBe(true)
    // No extra re-render when hasAudio remains true
    expect(renderCount).toBe(rendersBeforeCanPlay)

    // Start playing unmuted before 0.5s with 0 decoded bytes -> still true
    defineMediaProp(video, "paused", false)
    defineMediaProp(video, "currentTime", 0.25)
    await act(async () => {
      video.dispatchEvent(new Event("playing"))
      video.dispatchEvent(new Event("timeupdate"))
    })
    expect(latestState.hasAudio).toBe(true)

    // While muted past 0.5s with 0 decoded bytes -> still true (never falsely hide unmute button)
    await act(async () => {
      latestControls.mute()
    })
    defineMediaProp(video, "currentTime", 1.2)
    await act(async () => {
      video.dispatchEvent(new Event("timeupdate"))
    })
    expect(latestState.muted).toBe(true)
    expect(latestState.hasAudio).toBe(true)

    // Playing unmuted past 0.5s with 0 decoded audio bytes -> flips to false on timeupdate
    await act(async () => {
      latestControls.unmute()
    })
    defineMediaProp(video, "currentTime", 1.5)
    await act(async () => {
      video.dispatchEvent(new Event("timeupdate"))
    })
    expect(latestState.muted).toBe(false)
    expect(latestState.hasAudio).toBe(false)

    // Repeated playing/timeupdate with unchanged state causes zero extra re-renders
    const rendersWhileSilent = renderCount
    await act(async () => {
      video.dispatchEvent(new Event("playing"))
      video.dispatchEvent(new Event("timeupdate"))
    })
    expect(renderCount).toBe(rendersWhileSilent)

    // If audio bytes decode later, hasAudio flips back to true
    defineMediaProp(video, "webkitAudioDecodedByteCount", 4096)
    defineMediaProp(video, "currentTime", 1.8)
    await act(async () => {
      video.dispatchEvent(new Event("timeupdate"))
    })
    expect(latestState.hasAudio).toBe(true)

    // Switching to a silent video then changing src resets hasAudio back to true
    defineMediaProp(video, "webkitAudioDecodedByteCount", 0)
    defineMediaProp(video, "currentTime", 2)
    await act(async () => {
      video.dispatchEvent(new Event("timeupdate"))
    })
    expect(latestState.hasAudio).toBe(false)

    await act(async () => root.render(<Harness src="https://example.com/b.mp4" muted={false} />))
    expect(latestState.hasAudio).toBe(true)
  })

  it("supports MediaStream srcObject, audioTracks, and mozHasAudio precedence", async () => {
    let latestState!: HTMLMediaState

    const Harness = ({ src }: { src: string }) => {
      const [element, state] = useVideo({ src })
      latestState = state
      return <div>{element}</div>
    }

    await act(async () => root.render(<Harness src="https://example.com/tracks.mp4" />))
    const video = container.querySelector("video") as HTMLVideoElement

    // audioTracks length === 0 -> false; length > 0 -> true
    defineMediaProp(video, "audioTracks", { length: 0 })
    await act(async () => {
      video.dispatchEvent(new Event("canplay"))
    })
    expect(latestState.hasAudio).toBe(false)

    defineMediaProp(video, "audioTracks", [{ id: "a1" }])
    await act(async () => {
      video.dispatchEvent(new Event("playing"))
    })
    expect(latestState.hasAudio).toBe(true)

    // Clear audioTracks and test mozHasAudio
    delete (video as any).audioTracks
    defineMediaProp(video, "mozHasAudio", false)
    await act(async () => {
      video.dispatchEvent(new Event("canplay"))
    })
    expect(latestState.hasAudio).toBe(false)

    defineMediaProp(video, "mozHasAudio", true)
    await act(async () => {
      video.dispatchEvent(new Event("canplay"))
    })
    expect(latestState.hasAudio).toBe(true)

    // MediaStream srcObject takes precedence
    class FakeMediaStream {
      constructor(private tracks: unknown[]) {}
      getAudioTracks() {
        return this.tracks
      }
    }
    const prevMediaStream = (globalThis as any).MediaStream
    ;(globalThis as any).MediaStream = FakeMediaStream
    try {
      defineMediaProp(video, "srcObject", new FakeMediaStream([]))
      await act(async () => {
        video.dispatchEvent(new Event("canplay"))
      })
      expect(latestState.hasAudio).toBe(false)

      defineMediaProp(video, "srcObject", new FakeMediaStream([{ kind: "audio" }]))
      await act(async () => {
        video.dispatchEvent(new Event("canplay"))
      })
      expect(latestState.hasAudio).toBe(true)
    } finally {
      ;(globalThis as any).MediaStream = prevMediaStream
    }
  })
})

describe("VideoPlayer", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    document.body.innerHTML = ""
    vi.restoreAllMocks()
  })

  it('starts unmuted in variant="player", keeps VolumeControl accessible after Chromium canplay with 0 decoded bytes, and toggles mute/unmute', async () => {
    const playerRef: { current: VideoPlayerRef | null } = { current: null }

    await act(async () =>
      root.render(
        <VideoPlayer
          ref={(el) => {
            playerRef.current = el
          }}
          src="https://video.twimg.com/clip.mp4"
          poster="https://pbs.twimg.com/poster.jpg"
          variant="player"
          autoPlay={false}
          muted
        />,
      ),
    )

    const video = container.querySelector("video") as HTMLVideoElement
    expect(video).not.toBeNull()
    expect(video.muted).toBe(false)
    expect(video.getAttribute("poster")).toBe("https://pbs.twimg.com/poster.jpg")
    expect(playerRef.current?.getState().muted).toBe(false)
    expect(playerRef.current?.getState().hasAudio).toBe(true)

    // VolumeControl mute button is visible on mount
    let muteButton = container.querySelector(
      'button[aria-label="player.mute"]',
    ) as HTMLButtonElement
    expect(muteButton).not.toBeNull()

    // Chromium fires canplay with webkitAudioDecodedByteCount === 0 -> VolumeControl MUST remain visible
    defineMediaProp(video, "webkitAudioDecodedByteCount", 0)
    defineMediaProp(video, "paused", true)
    defineMediaProp(video, "currentTime", 0)
    await act(async () => {
      video.dispatchEvent(new Event("canplay"))
    })
    muteButton = container.querySelector('button[aria-label="player.mute"]') as HTMLButtonElement
    expect(muteButton).not.toBeNull()

    // Clicking VolumeControl toggles mute -> unmute cleanly
    await act(async () => {
      muteButton.click()
    })
    expect(video.muted).toBe(true)
    expect(playerRef.current?.getState().muted).toBe(true)

    const unmuteButton = container.querySelector(
      'button[aria-label="player.unmute"]',
    ) as HTMLButtonElement
    expect(unmuteButton).not.toBeNull()

    await act(async () => {
      unmuteButton.click()
    })
    expect(video.muted).toBe(false)
    expect(playerRef.current?.getState().muted).toBe(false)

    // Clicking <video> triggers play(), and clicking again while playing triggers pause()
    const playSpy = vi.spyOn(video, "play").mockResolvedValue()
    const pauseSpy = vi.spyOn(video, "pause").mockImplementation(() => {})
    await act(async () => {
      video.click()
    })
    expect(playSpy).toHaveBeenCalledTimes(1)

    defineMediaProp(video, "paused", false)
    await act(async () => {
      video.dispatchEvent(new Event("play"))
    })
    await act(async () => {
      video.click()
    })
    expect(pauseSpy).toHaveBeenCalledTimes(1)

    // Adjusting volume slider while muted automatically unmutes and sets volume
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="player.mute"]')?.click()
    })
    expect(video.muted).toBe(true)

    const volumeSlider = container.querySelector('[data-testid="volume-slider"]') as HTMLDivElement
    expect(volumeSlider).not.toBeNull()
    await act(async () => {
      volumeSlider.click()
    })
    expect(video.volume).toBe(0.4)
    expect(video.muted).toBe(false)

    // Truly silent video: playing unmuted past 0.5s with 0 decoded audio bytes hides VolumeControl
    defineMediaProp(video, "paused", false)
    defineMediaProp(video, "currentTime", 0.8)
    defineMediaProp(video, "webkitAudioDecodedByteCount", 0)
    await act(async () => {
      video.dispatchEvent(new Event("timeupdate"))
    })
    expect(playerRef.current?.getState().hasAudio).toBe(false)
    expect(container.querySelector('button[aria-label="player.mute"]')).toBeNull()
    expect(container.querySelector('button[aria-label="player.unmute"]')).toBeNull()
  })

  it('renders FloatMutedButton in variant="preview", stops propagation, and toggles mute/unmute', async () => {
    const parentClickSpy = vi.fn()

    await act(async () =>
      root.render(
        <div onClick={parentClickSpy}>
          <VideoPlayer src="https://video.twimg.com/preview.mp4" variant="preview" />
        </div>,
      ),
    )

    const video = container.querySelector("video") as HTMLVideoElement
    expect(video).not.toBeNull()
    expect(video.muted).toBe(true)

    // ControlBar is not shown in preview variant
    expect(container.querySelector('[data-testid="slider-root"]')).toBeNull()

    // Chromium canplay with webkitAudioDecodedByteCount === 0 keeps FloatMutedButton visible
    defineMediaProp(video, "webkitAudioDecodedByteCount", 0)
    defineMediaProp(video, "paused", false)
    defineMediaProp(video, "currentTime", 1.2)
    await act(async () => {
      video.dispatchEvent(new Event("canplay"))
      video.dispatchEvent(new Event("timeupdate"))
    })

    const floatUnmuteBtn = container.querySelector(
      'button[aria-label="player.unmute"]',
    ) as HTMLButtonElement
    expect(floatUnmuteBtn).not.toBeNull()

    // Clicking FloatMutedButton stops propagation and unmutes
    await act(async () => {
      floatUnmuteBtn.click()
    })
    expect(parentClickSpy).not.toHaveBeenCalled()
    expect(video.muted).toBe(false)

    // Clicking again stops propagation and re-mutes
    const floatMuteBtn = container.querySelector(
      'button[aria-label="player.mute"]',
    ) as HTMLButtonElement
    expect(floatMuteBtn).not.toBeNull()

    await act(async () => {
      floatMuteBtn.click()
    })
    expect(parentClickSpy).not.toHaveBeenCalled()
    expect(video.muted).toBe(true)
  })

  it("delegates player.download control-bar button to ipcServices.app.download in Electron", async () => {
    electronState.inElectron = true
    electronState.downloadSpy.mockReset().mockResolvedValueOnce(undefined)

    await act(async () =>
      root.render(
        <VideoPlayer
          src="https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/clip.mp4?tag=12"
          variant="player"
        />,
      ),
    )

    const downloadBtn = container.querySelector(
      'button[aria-label="player.download"]',
    ) as HTMLButtonElement
    expect(downloadBtn).not.toBeNull()

    await act(async () => {
      downloadBtn.click()
    })

    expect(electronState.downloadSpy).toHaveBeenCalledWith(
      "https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/clip.mp4?tag=12",
    )
  })
})
