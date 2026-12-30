"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import {
  Check,
  Music2,
  Download,
  Loader2,
  Sparkles,
  Search,
  Square,
  Play,
  Pause,
  Pencil,
  X,
  RotateCcw,
  ExternalLink,
  Radio,
  ChevronDown,
  RefreshCw,
} from "lucide-react"
import { Progress } from "@/components/ui/progress"
import { ScrollArea } from "@/components/ui/scroll-area"
import { toast, Toaster } from "react-hot-toast"
import Image from "next/image"
import type { Track, ServiceTheme } from "@/lib/types"
import { API_URL, refreshApiUrl, apiFetch } from "@/lib/api"
import { serviceTheme, serviceLabels, serviceIcons, detectServiceFromUrl } from "@/lib/themes"

type RoadmapVersion = {
  label: string
  title: string
  description: string
}

const ROADMAP_TODO: RoadmapVersion[] = [
  {
    label: "v4.0.0",
    title: "Spotterfy Web Player",
    description:
      "Build Spotterfy as a web player that can stream and download songs from Spotify, YouTube and SoundCloud. It works the same as the Android app and supports the same features, but in your browser.",
  },
  {
    label: "v3.0.0",
    title: "Spotterfy Android App",
    description:
      "Build Spotterfy as an Android app that can stream and download tracks from Spotify, YouTube, and SoundCloud, with custom profiles, imported Spotify profiles, and saved playlist URLs.",
  },
]

const ROADMAP_HISTORY: RoadmapVersion[] = [
  {
    label: "v2.3.0",
    title: "Threading & Proxying",
    description:
      "Added support for multi-threaded downloading and faster fetching. The application now uses proxying through Cloudflare WARP for reliable YouTube access and potential YouTube IP-block bypass.",
  },
  {
    label: "v2.2.0",
    title: "Multi-Source Downloads",
    description:
      "Download songs and playlists from Spotify, YouTube, and SoundCloud with auto-detection and per-service streaming.",
  },
  {
    label: "v2.1.0",
    title: "YouTube Source Review",
    description:
      "Added in-browser track previewing and YouTube URL override per track, so you can fix wrong matches before downloading.",
  },
  {
    label: "v2.0.0",
    title: "Updated UI",
    description: "Refreshed the UI and added song selection and cancellation controls.",
  },
  {
    label: "v1.0.0",
    title: "Spotify Playlist Downloads",
    description: "Introduced Spotify URL processing for songs and playlists.",
  },
  {
    label: "base",
    title: "Sunnify Fork",
    description: "Forked from sunnypattel/sunnify-spotify-downloader.",
  },
]

function RoadmapAccordionItem({
  version,
  isOpen,
  onToggle,
}: {
  version: RoadmapVersion
  isOpen: boolean
  onToggle: () => void
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-white/10 bg-white/[0.03]">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        aria-label={`Toggle ${version.label} details`}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-white/[0.06]"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
            {version.label}
          </span>
          <span className="truncate font-semibold text-zinc-100">{version.title}</span>
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform duration-200 ${
            isOpen ? "rotate-180" : ""
          }`}
        />
      </button>
      <div
        className={`grid transition-all duration-200 ease-out ${
          isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="overflow-hidden">
          <p className="cursor-text select-text px-3 pb-3 pt-2 text-[13px] leading-relaxed text-zinc-300">
            {version.description}
          </p>
        </div>
      </div>
    </div>
  )
}

export default function SpotifyDownloaderApp({ initialJobId }: { initialJobId?: string }) {
  const router = useRouter()
  const inputRef = useRef<HTMLInputElement>(null)
  const [playlistLink, setPlaylistLink] = useState("")

  // YouTube search-as-you-type state
  const [ytQuery, setYtQuery] = useState("")
  const [ytResults, setYtResults] = useState<Track[]>([])
  const [ytSearchLoading, setYtSearchLoading] = useState(false)
  const [ytSearchError, setYtSearchError] = useState("")
  const ytSearchAbortRef = useRef<AbortController | null>(null)
  const ytSearchSeqRef = useRef(0)

  const [backendOnline, setBackendOnline] = useState<boolean | null>(null)
  const [warpConnected, setWarpConnected] = useState<boolean | null>(null)

  const [expandedVersions, setExpandedVersions] = useState<Set<string>>(new Set())
  const toggleVersion = (label: string) =>
    setExpandedVersions((prev) => {
      const next = new Set(prev)
      if (next.has(label)) next.delete(label)
      else next.add(label)
      return next
    })

  const [showRoadmap, setShowRoadmap] = useState(false)
  const roadmapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setPlaylistLink("")
  }, [])

  useEffect(() => {
    refreshApiUrl()

    const checkStatus = async () => {
      console.log(`[Health] Polling backend health at ${API_URL}/api/health...`)
      try {
        const controller = new AbortController()
        const timeoutId = setTimeout(() => controller.abort(), 4000)
        const res = await apiFetch(`${API_URL}/api/health`, { signal: controller.signal })
        clearTimeout(timeoutId)
        if (res.ok) {
          const data = await res.json()
          if (data.online) {
            setBackendOnline(true)
            setWarpConnected(data.warp?.connected ?? false)
            console.log("[Health] Backend is online!")
            return
          }
        }
        setBackendOnline(false)
        setWarpConnected(false)
        console.log("[Health] Backend returned non-OK status or not online.")
      } catch (e: any) {
        setBackendOnline(false)
        setWarpConnected(false)
        if (e?.name === "AbortError") {
          console.warn("[Health] Health check request timed out.")
        } else {
          console.error("[Health] Failed to reach backend:", e)
        }
      }
    }

    checkStatus()

    const statusInterval = setInterval(checkStatus, 30000)
    return () => clearInterval(statusInterval)
  }, [])

  // Debounced YouTube search-as-you-type (stale requests are aborted/ignored)
  useEffect(() => {
    const query = ytQuery.trim()
    const seq = ++ytSearchSeqRef.current
    ytSearchAbortRef.current?.abort()
    ytSearchAbortRef.current = null

    if (query.length < 2) {
      setYtResults([])
      setYtSearchLoading(false)
      setYtSearchError("")
      return
    }

    setYtSearchLoading(true)
    setYtSearchError("")

    const timer = setTimeout(async () => {
      const controller = new AbortController()
      ytSearchAbortRef.current = controller
      try {
        const res = await apiFetch(
          `${API_URL}/api/search-tracks?q=${encodeURIComponent(query)}&limit=15`,
          { signal: controller.signal }
        )
        if (!res.ok) {
          const body = await res.json().catch(() => ({}))
          throw new Error(body?.error || `Search failed (HTTP ${res.status})`)
        }
        const data = await res.json()
        if (seq !== ytSearchSeqRef.current) return
        setYtResults(Array.isArray(data.tracks) ? data.tracks : [])
      } catch (err: any) {
        if (err?.name === "AbortError" || seq !== ytSearchSeqRef.current) return
        setYtSearchError(err?.message || "Search failed")
        setYtResults([])
      } finally {
        if (seq === ytSearchSeqRef.current) setYtSearchLoading(false)
      }
    }, 350)

    return () => clearTimeout(timer)
  }, [ytQuery])

  const [downloadProgress, setDownloadProgress] = useState(0)
  const [songsDownloaded, setSongsDownloaded] = useState(0)
  const [totalSongs, setTotalSongs] = useState(0)
  const [playlistName, setPlaylistName] = useState("")
  const [isProcessing, setIsProcessing] = useState(false)
  const [statusMessage, setStatusMessage] = useState("Paste a Spotify URL to begin")
  const [tracks, setTracks] = useState<Track[]>([])
  const [selectedTrack, setSelectedTrack] = useState<Track | null>(null)
  const [selectedTrackIds, setSelectedTrackIds] = useState<string[]>([])
  const [isDownloadingTrack, setIsDownloadingTrack] = useState<string | null>(null)
  const [activeAbortController, setActiveAbortController] = useState<AbortController | null>(null)
  const [isDownloadingAll, setIsDownloadingAll] = useState(false)
  const [isDownloadingIndividually, setIsDownloadingIndividually] = useState(false)
  const [activePlaylistJobId, setActivePlaylistJobId] = useState<string | null>(null)
  const [scrapeProgress, setScrapeProgress] = useState<{ total: number; completed: number } | null>(
    null
  )
  const [fetchElapsed, setFetchElapsed] = useState(0)
  const fetchTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const [playlistDownloadProgress, setPlaylistDownloadProgress] = useState(0)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [trackProgress, setTrackProgress] = useState<Record<string, number>>({})
  const trackProgressIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const playlistProgressIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const playlistStartAbortRef = useRef<AbortController | null>(null)
  const playlistStatusAbortRef = useRef<AbortController | null>(null)
  const playlistCancelRequestedRef = useRef(false)
  const indivCancelRequestedRef = useRef(false)

  // Source URL override state
  const [urlOverrides, setUrlOverrides] = useState<Record<string, string>>({})
  const [isEditingUrl, setIsEditingUrl] = useState(false)
  const [urlDraft, setUrlDraft] = useState("")
  const [isResolvingUrl, setIsResolvingUrl] = useState(false)
  const [urlMeta, setUrlMeta] = useState<
    Record<string, { title: string; channel: string; thumbnail: string; duration: number } | null>
  >({})
  const getTrackArtwork = (trackId: string, cover: string) =>
    cover || urlMeta[trackId]?.thumbnail || ""

  // Service selector state
  const [selectedService, setSelectedService] = useState<string>("auto")
  const [fetchedService, setFetchedService] = useState<string>("spotify")
  const [showServiceDropdown, setShowServiceDropdown] = useState(false)
  const serviceDropdownRef = useRef<HTMLDivElement | null>(null)

  const detectedService = detectServiceFromUrl(playlistLink)
  const effectiveService =
    selectedService === "auto" ? detectedService || "spotify" : selectedService

  const t = serviceTheme[effectiveService]

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (serviceDropdownRef.current && !serviceDropdownRef.current.contains(e.target as Node)) {
        setShowServiceDropdown(false)
      }
    }
    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [])

  // Close the version roadmap popover when clicking outside of it
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (showRoadmap && roadmapRef.current && !roadmapRef.current.contains(e.target as Node)) {
        setShowRoadmap(false)
      }
    }
    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [showRoadmap])

  // Autofocus the URL input on mount
  useEffect(() => {
    if (!initialJobId) {
      inputRef.current?.focus()
    }
  }, [initialJobId])

  // Warn before closing tab if work is in progress
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (isProcessing || isDownloadingAll || isDownloadingTrack || isDownloadingIndividually) {
        e.preventDefault()
        e.returnValue = ""
      }
    }
    window.addEventListener("beforeunload", handler)
    return () => window.removeEventListener("beforeunload", handler)
  }, [isProcessing, isDownloadingAll, isDownloadingTrack, isDownloadingIndividually])

  // Resume a job from URL (when navigated to /job/:jobId)
  const resumeJob = useCallback(
    async (jobId: string) => {
      setIsProcessing(true)
      setFetchedService(effectiveService)
      setDownloadProgress(0)
      setSongsDownloaded(0)
      setTotalSongs(0)
      setScrapeProgress(null)
      setFetchElapsed(0)
      setStatusMessage("Resuming fetch…")
      setTracks([])
      setSelectedTrack(null)

      if (fetchTimerRef.current) clearInterval(fetchTimerRef.current)
      fetchTimerRef.current = setInterval(() => {
        setFetchElapsed((prev) => prev + 1)
      }, 1000)

      const progressInterval = setInterval(async () => {
        try {
          const res = await apiFetch(`${API_URL}/api/scrape-progress/${jobId}`)
          if (res.status === 429) return // rate-limited: skip this tick, keep polling
          if (!res.ok) {
            if (res.status !== 404) return // transient error: skip this tick, keep polling
            clearInterval(progressInterval)
            if (fetchTimerRef.current) {
              clearInterval(fetchTimerRef.current)
              fetchTimerRef.current = null
            }
            setIsProcessing(false)
            setStatusMessage("Job not found - start a new search to fetch songs")
            toast.error("This job could not be found. Start a new search to fetch songs.", {
              id: "resume-toast",
            })
            return
          }
          const data = await res.json()
          if (data.total > 0) {
            setScrapeProgress({ total: data.total, completed: data.completed })
            setStatusMessage(`Fetching track ${data.completed} / ${data.total}…`)
          }

          if (data.status === "complete") {
            clearInterval(progressInterval)
            if (fetchTimerRef.current) {
              clearInterval(fetchTimerRef.current)
              fetchTimerRef.current = null
            }
            const resultRes = await apiFetch(`${API_URL}/api/scrape-result/${jobId}`)
            if (!resultRes.ok) throw new Error("Failed to fetch scrape result")
            const resultData = await resultRes.json()

            setPlaylistName(resultData.playlistName || "Playlist")
            // Spotify share links (open.spotify.com/s/<code>) resolve to a real
            // playlist URL server-side; swap it in so the input, the refresh
            // button and any later re-fetch all use the canonical link.
            if (resultData.canonicalUrl) {
              setPlaylistLink(resultData.canonicalUrl)
            }
            const processedTracks: Track[] = resultData.tracks || []
            setTracks(processedTracks)
            setTotalSongs(processedTracks.length)
            setSongsDownloaded(processedTracks.length)
            setDownloadProgress(100)
            setScrapeProgress({ total: processedTracks.length, completed: processedTracks.length })
            setFetchElapsed((finalElapsed) => {
              setStatusMessage(
                `Found ${processedTracks.length} tracks (fetched in ${finalElapsed}s)`
              )
              return finalElapsed
            })
            if (processedTracks.length > 0) {
              setSelectedTrack(processedTracks[0])
            }
            toast.success(`Loaded ${processedTracks.length} tracks!`, { id: "loaded-toast" })
            setIsProcessing(false)
          } else if (data.status === "error") {
            clearInterval(progressInterval)
            if (fetchTimerRef.current) {
              clearInterval(fetchTimerRef.current)
              fetchTimerRef.current = null
            }
            const errorResult = await apiFetch(`${API_URL}/api/scrape-result/${jobId}`).catch(
              () => null
            )
            const errMsg = errorResult?.ok ? (await errorResult.json()).error : "Scraping failed"
            toast.error(errMsg)
            setFetchElapsed((finalElapsed) => {
              setStatusMessage(`Error - try again (last attempt: ${finalElapsed}s)`)
              return finalElapsed
            })
            setIsProcessing(false)
          }
        } catch (error) {
          clearInterval(progressInterval)
          if (fetchTimerRef.current) {
            clearInterval(fetchTimerRef.current)
            fetchTimerRef.current = null
          }
          console.error("Error:", error)
          toast.error("Failed to resume job")
          setFetchElapsed((finalElapsed) => {
            setStatusMessage(`Error - try again (last attempt: ${finalElapsed}s)`)
            return finalElapsed
          })
          setIsProcessing(false)
        }
      }, 500)
    },
    [effectiveService]
  )

  // On mount: if we have an initialJobId, start polling immediately
  useEffect(() => {
    if (initialJobId) {
      resumeJob(initialJobId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialJobId])

  // Streaming state
  const [streamingTrackId, setStreamingTrackId] = useState<string | null>(null)
  const [isLoadingStream, setIsLoadingStream] = useState(false)
  const [isPlaying, setIsPlaying] = useState(false)
  const [streamProgress, setStreamProgress] = useState(0) // 0-1
  const [streamDuration, setStreamDuration] = useState(0)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const trackCancelRequestedRef = useRef<Set<string>>(new Set())
  const streamStopRequestedRef = useRef(false)

  const progressBarClassName =
    "h-3 bg-[var(--clr-progressBg)] [&>div]:bg-[var(--clr-progressBar)] rounded-full"
  const allTracksSelected = tracks.length > 0 && selectedTrackIds.length === tracks.length
  const selectedDownloadTracks = tracks.filter((track) => selectedTrackIds.includes(track.id))

  const clearTrackProgressInterval = () => {
    if (trackProgressIntervalRef.current) {
      clearInterval(trackProgressIntervalRef.current)
      trackProgressIntervalRef.current = null
    }
  }

  const clearPlaylistProgressInterval = () => {
    if (playlistProgressIntervalRef.current) {
      clearInterval(playlistProgressIntervalRef.current)
      playlistProgressIntervalRef.current = null
    }
  }

  useEffect(() => {
    setSelectedTrackIds(tracks.map((track) => track.id))
  }, [tracks])

  useEffect(() => {
    if (tracks.length === 0 && ytResults.length === 0 && ytQuery.trim().length < 2) {
      document.body.style.overflow = "hidden"
    } else {
      document.body.style.overflow = "unset"
    }
    return () => {
      document.body.style.overflow = "unset"
    }
  }, [tracks.length, ytResults.length, ytQuery])

  const toggleTrackSelection = (trackId: string) => {
    setSelectedTrackIds((prev) =>
      prev.includes(trackId) ? prev.filter((id) => id !== trackId) : [...prev, trackId]
    )
  }

  const toggleAllTrackSelection = () => {
    setSelectedTrackIds(allTracksSelected ? [] : tracks.map((track) => track.id))
  }

  const getPlaylistProgress = (progressByTrack: Record<string, number>) => {
    if (selectedDownloadTracks.length === 0) return 0

    const total = selectedDownloadTracks.reduce((sum, track) => {
      const progress = progressByTrack[track.id] ?? 0
      return sum + Math.max(0, Math.min(100, progress))
    }, 0)

    return total / selectedDownloadTracks.length
  }

  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      const timeoutId = window.setTimeout(() => {
        cleanup()
        resolve()
      }, ms)

      const cleanup = () => {
        window.clearTimeout(timeoutId)
        signal?.removeEventListener("abort", onAbort)
      }

      const onAbort = () => {
        cleanup()
        resolve()
      }

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true })
      }
    })

  const cancelTrackDownload = async (trackId: string) => {
    if (isDownloadingTrack !== trackId) return
    trackCancelRequestedRef.current.add(trackId)
    clearTrackProgressInterval()
    activeAbortController?.abort()
    setTrackProgress((prev) => {
      const newState = { ...prev }
      delete newState[trackId]
      return newState
    })
    setIsDownloadingTrack(null)
    setActiveAbortController(null)

    try {
      await apiFetch(`${API_URL}/api/cancel-track/${trackId}`, { method: "POST" })
    } catch (e) {
      console.error("Failed to notify backend about track cancellation", e)
    }
  }

  // ---- YouTube URL management ----

  const startEditingUrl = (track: Track) => {
    setIsEditingUrl(true)
    setUrlDraft(urlOverrides[track.id] || "")
  }

  const cancelEditingUrl = () => {
    setIsEditingUrl(false)
    setUrlDraft("")
  }

  const resetUrl = (trackId: string) => {
    setUrlOverrides((prev) => {
      const n = { ...prev }
      delete n[trackId]
      return n
    })
    setUrlMeta((prev) => {
      const n = { ...prev }
      delete n[trackId]
      return n
    })
    setIsEditingUrl(false)
    setUrlDraft("")
    toast.success("Reset to auto-detected source")
  }

  const saveUrl = async (track: Track) => {
    const url = urlDraft.trim()
    if (!url) {
      toast.error("Please enter a URL")
      return
    }
    if (!(url.startsWith("https://") || url.startsWith("http://"))) {
      toast.error("URL must start with http:// or https://")
      return
    }
    setIsResolvingUrl(true)
    try {
      const res = await apiFetch(`${API_URL}/api/resolve-youtube-url`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ youtubeUrl: url }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err.error || "Could not resolve URL")
      }
      const meta = await res.json()
      setUrlOverrides((prev) => ({ ...prev, [track.id]: url }))
      setUrlMeta((prev) => ({ ...prev, [track.id]: meta }))
      setIsEditingUrl(false)
      setUrlDraft("")
      toast.success("Source updated")
    } catch (err: any) {
      toast.error(err.message || "Failed to resolve URL")
    } finally {
      setIsResolvingUrl(false)
    }
  }

  // ---- Audio streaming ----

  const stopStream = () => {
    streamStopRequestedRef.current = true
    const audio = audioRef.current
    if (audio) {
      audio.onerror = null
      audio.onloadedmetadata = null
      audio.ontimeupdate = null
      audio.onended = null
      audio.pause()
      audio.removeAttribute("src")
      audio.load()
    }
    setStreamingTrackId(null)
    setIsPlaying(false)
    setIsLoadingStream(false)
    setStreamProgress(0)
    setStreamDuration(0)
  }

  const toggleStream = async (track: Track) => {
    if (streamingTrackId === track.id && audioRef.current) {
      if (isPlaying) {
        audioRef.current.pause()
        setIsPlaying(false)
      } else {
        audioRef.current.play()
        setIsPlaying(true)
      }
      return
    }

    stopStream()
    streamStopRequestedRef.current = false

    setStreamingTrackId(track.id)
    setIsLoadingStream(true)

    try {
      const sourceUrl = urlOverrides[track.id] || track.sourceUrl || ""
      const streamUrl = sourceUrl
        ? `${API_URL}/api/stream?source_url=${encodeURIComponent(sourceUrl)}`
        : `${API_URL}/api/stream`

      const checkResp = await apiFetch(streamUrl, { method: "GET", headers: { Range: "bytes=0-0" } })
      if (!checkResp.ok) {
        let errMsg = `Stream error (HTTP ${checkResp.status})`
        try {
          const body = await checkResp.json()
          if (body?.error) errMsg = body.error
        } catch {}
        toast.error(errMsg)
        stopStream()
        return
      }
      checkResp.body?.cancel()

      if (!audioRef.current) {
        audioRef.current = new Audio()
      }
      const audio = audioRef.current
      audio.src = streamUrl
      audio.onloadedmetadata = () => {
        if (streamStopRequestedRef.current) return
        setStreamDuration(audio.duration || 0)
        setIsLoadingStream(false)
      }
      audio.ontimeupdate = () => {
        if (streamStopRequestedRef.current) return
        if (audio.duration) setStreamProgress(audio.currentTime / audio.duration)
      }
      audio.onended = () => {
        if (streamStopRequestedRef.current) return
        setIsPlaying(false)
        setStreamProgress(1)
      }
      audio.onerror = () => {
        if (streamStopRequestedRef.current) return
        const mediaErr = audio.error
        let detail = "Stream playback error"
        if (mediaErr) {
          const codes: Record<number, string> = {
            1: "Media aborted",
            2: "Network error loading audio",
            3: "Audio decoding failed",
            4: "Audio format not supported",
          }
          detail = codes[mediaErr.code] || `Media error code ${mediaErr.code}`
          if (mediaErr.message) detail += `: ${mediaErr.message}`
        }
        toast.error(detail)
        stopStream()
      }
      const playPromise = audio.play()
      if (playPromise) {
        await playPromise
      }
      setIsPlaying(true)
    } catch (err: any) {
      if (streamStopRequestedRef.current || err?.name === "AbortError") {
        return
      }
      toast.error(err.message || "Failed to stream track")
      stopStream()
    } finally {
      if (streamStopRequestedRef.current) {
        streamStopRequestedRef.current = false
      }
      setIsLoadingStream(false)
    }
  }

  const seekStream = (ratio: number) => {
    if (audioRef.current && streamDuration) {
      audioRef.current.currentTime = ratio * streamDuration
      setStreamProgress(ratio)
    }
  }

  // Cleanup audio and timers on unmount
  useEffect(() => {
    return () => {
      stopStream()
      ytSearchAbortRef.current?.abort()
      if (fetchTimerRef.current) clearInterval(fetchTimerRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const formatDurationMs = (ms?: number) => {
    if (!ms || ms <= 0) return ""
    const totalSeconds = Math.round(ms / 1000)
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    return `${minutes}:${String(seconds).padStart(2, "0")}`
  }

  const openYtResultsAsPlaylist = () => {
    if (ytResults.length === 0) return
    const label = ytQuery.trim() ? `YouTube: ${ytQuery.trim()}` : "YouTube Search"
    setPlaylistName(label)
    setFetchedService("youtube")
    setTracks(ytResults)
    setSelectedTrack(ytResults[0])
    setFetchElapsed(0)
    setScrapeProgress(null)
    setDownloadProgress(100)
    setTotalSongs(ytResults.length)
    setSongsDownloaded(ytResults.length)
    setStatusMessage(`Found ${ytResults.length} tracks`)
  }

  const cancelPlaylistDownload = async () => {
    playlistCancelRequestedRef.current = true
    clearPlaylistProgressInterval()
    playlistStartAbortRef.current?.abort()
    playlistStatusAbortRef.current?.abort()
    toast.loading("Cancelling playlist download...", { id: "download-toast" })

    try {
      if (!activePlaylistJobId) {
        return
      }
      await apiFetch(`${API_URL}/api/cancel-playlist/${activePlaylistJobId}`, { method: "POST" })
      toast.success("Playlist download cancelled", { id: "download-toast" })
    } catch (e) {
      console.error("Failed to notify backend about playlist cancellation", e)
      toast.error("Failed to cancel playlist download", { id: "download-toast" })
    }
  }

  const downloadTrack = async (track: Track) => {
    const controller = new AbortController()
    try {
      trackCancelRequestedRef.current.delete(track.id)
      setIsDownloadingTrack(track.id)
      setTrackProgress((prev) => ({ ...prev, [track.id]: 0 }))

      setActiveAbortController(controller)

      clearTrackProgressInterval()
      trackProgressIntervalRef.current = setInterval(async () => {
        try {
          const res = await apiFetch(`${API_URL}/api/progress/${track.id}`)
          if (res.ok) {
            const data = await res.json()
            setTrackProgress((prev) => ({ ...prev, [track.id]: data.progress || 0 }))
          }
        } catch (e) {}
      }, 500)

      const sourceUrl = urlOverrides[track.id] || track.sourceUrl || ""
      const response = await apiFetch(`${API_URL}/api/download-track`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...track, sourceUrl }),
        signal: controller.signal,
      })

      clearTrackProgressInterval()
      if (controller.signal.aborted || trackCancelRequestedRef.current.has(track.id)) {
        throw new DOMException("The operation was aborted.", "AbortError")
      }

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}))
        throw new Error(errorData.message || "Download failed")
      }

      const blob = await response.blob()
      if (controller.signal.aborted || trackCancelRequestedRef.current.has(track.id)) {
        throw new DOMException("The operation was aborted.", "AbortError")
      }
      setTrackProgress((prev) => ({ ...prev, [track.id]: 100 }))
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `${track.title} - ${track.artists}.mp3`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      window.URL.revokeObjectURL(url)
      toast.success(`Downloaded ${track.title}`)

      setTimeout(() => {
        setTrackProgress((prev) => {
          if (prev[track.id] === -1) return prev
          const newState = { ...prev }
          delete newState[track.id]
          return newState
        })
      }, 1500)
    } catch (err: any) {
      clearTrackProgressInterval()

      if (err.name === "AbortError" || trackCancelRequestedRef.current.has(track.id)) {
        apiFetch(`${API_URL}/api/cancel-track/${track.id}`, { method: "POST" }).catch(() => {})
        toast(`Cancelled: ${track.title}`, { icon: <X className="h-4 w-4 text-zinc-400" /> })
        setTrackProgress((prev) => {
          const newState = { ...prev }
          delete newState[track.id]
          return newState
        })
        trackCancelRequestedRef.current.delete(track.id)
      } else {
        console.error(err)
        toast.error(err.message || "Download failed - tap Retry to try again")
        setTrackProgress((prev) => ({ ...prev, [track.id]: -1 }))
        setTimeout(() => {
          setTrackProgress((prev) => {
            const newState = { ...prev }
            delete newState[track.id]
            return newState
          })
        }, 5000)
      }
    } finally {
      setIsDownloadingTrack(null)
      setActiveAbortController(null)
      trackCancelRequestedRef.current.delete(track.id)
    }
  }

  const cancelIndivDownloads = () => {
    indivCancelRequestedRef.current = true
    activeAbortController?.abort()
    clearTrackProgressInterval()
    toast("Cancelling downloads...", { id: "indiv-download" })
  }

  const downloadAllIndividually = async () => {
    if (selectedDownloadTracks.length === 0) {
      toast.error("Select at least one song to download")
      return
    }
    indivCancelRequestedRef.current = false
    setIsDownloadingIndividually(true)
    toast.loading(`Downloading ${selectedDownloadTracks.length} tracks individually...`, {
      id: "indiv-download",
    })
    for (const track of selectedDownloadTracks) {
      if (indivCancelRequestedRef.current) break
      if (selectedTrackIds.includes(track.id)) {
        const controller = new AbortController()
        try {
          setIsDownloadingTrack(track.id)
          setTrackProgress((prev) => ({ ...prev, [track.id]: 0 }))

          trackCancelRequestedRef.current.delete(track.id)
          setActiveAbortController(controller)

          const sourceUrl = urlOverrides[track.id] || track.sourceUrl || ""
          const response = await apiFetch(`${API_URL}/api/download-track`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...track, sourceUrl }),
            signal: controller.signal,
          })

          if (controller.signal.aborted || trackCancelRequestedRef.current.has(track.id)) {
            throw new DOMException("The operation was aborted.", "AbortError")
          }

          if (!response.ok) {
            const errorData = await response.json().catch(() => ({}))
            throw new Error(errorData.message || "Download failed")
          }

          const blob = await response.blob()
          if (controller.signal.aborted || trackCancelRequestedRef.current.has(track.id)) {
            throw new DOMException("The operation was aborted.", "AbortError")
          }
          setTrackProgress((prev) => ({ ...prev, [track.id]: 100 }))
          const url = window.URL.createObjectURL(blob)
          const a = document.createElement("a")
          a.href = url
          a.download = `${track.title} - ${track.artists}.mp3`
          document.body.appendChild(a)
          a.click()
          document.body.removeChild(a)
          window.URL.revokeObjectURL(url)
        } catch (err: any) {
          if (err.name === "AbortError" || trackCancelRequestedRef.current.has(track.id)) {
            apiFetch(`${API_URL}/api/cancel-track/${track.id}`, { method: "POST" }).catch(() => {})
            toast(`Cancelled: ${track.title}`, { icon: <X className="h-4 w-4 text-zinc-400" /> })
            setTrackProgress((prev) => {
              const newState = { ...prev }
              delete newState[track.id]
              return newState
            })
            trackCancelRequestedRef.current.delete(track.id)
          } else {
            console.error(err)
            toast.error(`Failed: ${track.title} - tap Retry to try again`)
            setTrackProgress((prev) => ({ ...prev, [track.id]: -1 }))
            setTimeout(() => {
              setTrackProgress((prev) => {
                const newState = { ...prev }
                delete newState[track.id]
                return newState
              })
            }, 5000)
          }
        } finally {
          setIsDownloadingTrack(null)
          setActiveAbortController(null)
          trackCancelRequestedRef.current.delete(track.id)
          setTimeout(() => {
            setTrackProgress((prev) => {
              const newState = { ...prev }
              delete newState[track.id]
              return newState
            })
          }, 1500)
        }
      }
    }
    if (indivCancelRequestedRef.current) {
      toast("Individual downloads cancelled", { id: "indiv-download" })
    } else {
      toast.success("All tracks downloaded", { id: "indiv-download" })
    }
    setIsDownloadingIndividually(false)
    indivCancelRequestedRef.current = false
  }

  const downloadAll = async () => {
    if (selectedDownloadTracks.length === 0) {
      toast.error("Select at least one song to download")
      return
    }
    try {
      setIsDownloadingAll(true)
      setPlaylistDownloadProgress(0)
      setActivePlaylistJobId(null)
      playlistCancelRequestedRef.current = false
      playlistStartAbortRef.current = new AbortController()
      playlistStatusAbortRef.current = new AbortController()
      toast.loading("Downloading playlist, this might take a while...", { id: "download-toast" })

      setTrackProgress((prev) => {
        const ns = { ...prev }
        selectedDownloadTracks.forEach((track) => {
          ns[track.id] = 0
        })
        return ns
      })

      clearPlaylistProgressInterval()
      playlistProgressIntervalRef.current = setInterval(async () => {
        try {
          const res = await apiFetch(`${API_URL}/api/progress/all`)
          if (res.ok) {
            const data = await res.json()
            setTrackProgress((prev) => {
              const ns = { ...prev }
              selectedDownloadTracks.forEach((t) => {
                if (data[t.id] !== undefined) {
                  ns[t.id] = data[t.id]
                }
              })
              setPlaylistDownloadProgress(getPlaylistProgress(ns))
              return ns
            })
          }
        } catch (e) {}
      }, 1000)

      const res = await apiFetch(`${API_URL}/api/download-playlist-zip`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tracks: selectedDownloadTracks.map((t) => ({
            ...t,
            sourceUrl: urlOverrides[t.id] || t.sourceUrl || "",
          })),
          playlistName,
        }),
        signal: playlistStartAbortRef.current?.signal,
      })

      if (!res.ok) {
        clearPlaylistProgressInterval()
        const errorData = await res.json().catch(() => ({}))
        throw new Error(errorData.message || "Failed to start playlist download")
      }

      const { job_id } = await res.json()
      if (!job_id) {
        clearPlaylistProgressInterval()
        throw new Error("No job ID received from server")
      }

      setActivePlaylistJobId(job_id)

      if (playlistCancelRequestedRef.current) {
        await apiFetch(`${API_URL}/api/cancel-playlist/${job_id}`, { method: "POST" }).catch(() => {})
        setTrackProgress({})
        setPlaylistDownloadProgress(0)
        toast.success("Playlist download cancelled", { id: "download-toast" })
        return
      }

      let jobFinished = false
      let success = false

      while (!jobFinished && !playlistCancelRequestedRef.current) {
        await sleep(2000, playlistStatusAbortRef.current?.signal)

        if (playlistCancelRequestedRef.current) {
          break
        }

        try {
          const statusRes = await apiFetch(`${API_URL}/api/job-status/${job_id}`, {
            signal: playlistStatusAbortRef.current?.signal,
          })
          if (!statusRes.ok) {
            toast.error(
              "This download job is no longer available - please start the download again.",
              { id: "download-toast" }
            )
            jobFinished = true
            break
          }

          const job = await statusRes.json()
          if (job.status === "completed") {
            jobFinished = true
            success = true
          } else if (job.status === "cancelled") {
            jobFinished = true
            toast.error("Playlist download cancelled", { id: "download-toast" })
          } else if (job.status === "error") {
            jobFinished = true
            throw new Error(job.message || "Background processing failed")
          } else {
            toast.loading("Downloading and zipping tracks...", { id: "download-toast" })
          }
        } catch (e: any) {
          if (playlistCancelRequestedRef.current || e?.name === "AbortError") {
            break
          }
          if (e.message.includes("Background processing failed")) throw e
        }
      }

      clearPlaylistProgressInterval()

      if (playlistCancelRequestedRef.current) {
        setTrackProgress({})
        setPlaylistDownloadProgress(0)
        return
      }

      if (success) {
        setPlaylistDownloadProgress(100)
        toast.loading("Finalizing ZIP file...", { id: "download-toast" })
        const downloadUrl = `${API_URL}/api/download-job/${job_id}`

        const a = document.createElement("a")
        a.href = downloadUrl
        a.download = `${playlistName || "Playlist"}.zip`
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)

        toast.success("Playlist downloaded", { id: "download-toast" })
      }

      setTimeout(() => {
        setTrackProgress({})
        setPlaylistDownloadProgress(0)
      }, 1500)
    } catch (err: any) {
      console.error(err)
      if (!playlistCancelRequestedRef.current) {
        toast.error(err.message || "Playlist download failed", { id: "download-toast" })
      }
      setTrackProgress({})
      setPlaylistDownloadProgress(0)
    } finally {
      clearPlaylistProgressInterval()
      playlistStartAbortRef.current?.abort()
      playlistStartAbortRef.current = null
      playlistStatusAbortRef.current?.abort()
      playlistStatusAbortRef.current = null
      setActivePlaylistJobId(null)
      setIsDownloadingAll(false)
      playlistCancelRequestedRef.current = false
    }
  }

  const handleProcess = async () => {
    if (!playlistLink) {
      toast.error("Please enter a URL")
      return
    }

    const detected = detectServiceFromUrl(playlistLink)
    if (!detected && selectedService === "auto") {
      toast.error("Unrecognized URL - please use Spotify, YouTube, or SoundCloud.")
      return
    }

    const progressJobId =
      crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`

    setIsProcessing(true)
    setFetchedService(effectiveService)
    setDownloadProgress(0)
    setSongsDownloaded(0)
    setTotalSongs(0)
    setScrapeProgress(null)
    setFetchElapsed(0)
    setStatusMessage("Fetching playlist/track data...")
    setTracks([])
    setSelectedTrack(null)

    if (fetchTimerRef.current) clearInterval(fetchTimerRef.current)
    fetchTimerRef.current = setInterval(() => {
      setFetchElapsed((prev) => prev + 1)
    }, 1000)

    try {
      const startRes = await apiFetch(`${API_URL}/api/scrape-playlist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          playlistUrl: playlistLink,
          service: effectiveService,
          progressJobId,
        }),
      })
      if (!startRes.ok) throw new Error("Failed to start scrape")
    } catch (error) {
      console.error("Error:", error)
      toast.error(error instanceof Error ? error.message : "Failed to process")
      setStatusMessage("Error - try again")
      setIsProcessing(false)
      return
    }

    router.push(`/job/${progressJobId}`)
  }

  const handleRefreshPlaylist = async () => {
    if (isProcessing || isRefreshing) return
    const targetUrl = playlistLink.trim()
    if (!targetUrl) {
      toast.error("Please enter a playlist URL to sync")
      return
    }

    const previousTracks = [...tracks]
    const progressJobId =
      crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`

    setIsRefreshing(true)
    toast.loading("Checking for playlist changes...", { id: "refresh-toast" })

    try {
      const startRes = await apiFetch(`${API_URL}/api/scrape-playlist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          playlistUrl: targetUrl,
          service: effectiveService,
          progressJobId,
        }),
      })
      if (!startRes.ok) throw new Error("Failed to start refresh")
    } catch (error) {
      console.error("Error:", error)
      toast.error("Failed to check playlist updates", { id: "refresh-toast" })
      setIsRefreshing(false)
      return
    }

    const checkInterval = setInterval(async () => {
      try {
        const res = await apiFetch(`${API_URL}/api/scrape-progress/${progressJobId}`)
        if (!res.ok) return
        const data = await res.json()

        if (data.status === "complete") {
          clearInterval(checkInterval)
          const resultRes = await apiFetch(`${API_URL}/api/scrape-result/${progressJobId}`)
          if (!resultRes.ok) throw new Error("Failed to fetch fresh tracks")
          const resultData = await resultRes.json()
          const newTracks: Track[] = resultData.tracks || []

          setTracks(newTracks)
          setPlaylistName(resultData.playlistName || playlistName)
          if (resultData.canonicalUrl) {
            setPlaylistLink(resultData.canonicalUrl)
          }
          setTotalSongs(newTracks.length)
          setSongsDownloaded(newTracks.length)
          setIsRefreshing(false)

          const prevIds = new Set(previousTracks.map((t) => t.id))
          const addedCount = newTracks.filter((t) => !prevIds.has(t.id)).length
          const removedCount = previousTracks.filter(
            (t) => !new Set(newTracks.map((n) => n.id)).has(t.id)
          ).length

          if (addedCount > 0 || removedCount > 0 || newTracks.length !== previousTracks.length) {
            toast.success(
              `Playlist updated! ${newTracks.length} tracks (${addedCount > 0 ? `+${addedCount} added` : ""}${removedCount > 0 ? ` -${removedCount} removed` : ""})`,
              { id: "refresh-toast" }
            )
          } else {
            toast.success(`Playlist is up to date (${newTracks.length} tracks)`, {
              id: "refresh-toast",
            })
          }
        } else if (data.status === "error") {
          clearInterval(checkInterval)
          setIsRefreshing(false)
          toast.error("Failed to refresh playlist", { id: "refresh-toast" })
        }
      } catch (err) {
        clearInterval(checkInterval)
        setIsRefreshing(false)
        toast.error("Failed to check playlist updates", { id: "refresh-toast" })
      }
    }, 500)
  }

  return (
    <div
      className={`selection:bg-[var(--clr-primaryBg)]/40 min-h-dvh bg-[#07110b] font-sans text-zinc-50 ${tracks.length === 0 ? "h-dvh overflow-hidden" : ""}`}
      style={
        {
          "--clr-primary": t.primary,
          "--clr-primaryLight": t.primaryLight,
          "--clr-primaryDark": t.primaryDark,
          "--clr-primaryBg": t.primaryBg,
          "--clr-primaryBgLight": t.primaryBgLight,
          "--clr-primaryText": t.primaryText,
          "--clr-primaryTextLight": t.primaryTextLight,
          "--clr-primaryTextMuted": t.primaryTextMuted,
          "--clr-border": t.border,
          "--clr-borderLight": t.borderLight,
          "--clr-borderSubtle": t.borderSubtle,
          "--clr-bgCard": t.bgCard,
          "--clr-bgCardLight": t.bgCardLight,
          "--clr-bgCardLighter": t.bgCardLighter,
          "--clr-glowRgba": t.glowRgba,
          "--clr-progressBg": t.progressBg,
          "--clr-progressBar": t.progressBar,
          "--clr-shadowRgba": t.shadowRgba,
          "--clr-gradient1": t.gradient1,
          "--clr-gradient2": t.gradient2,
        } as React.CSSProperties
      }
    >
      {/* Background Gradient */}
      <div className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
        <div className="absolute -left-[10%] -top-[25%] h-[80%] w-[80%] rounded-full bg-[var(--clr-gradient1)] mix-blend-screen blur-[140px]" />
        <div className="absolute -right-[10%] top-[20%] h-[60%] w-[60%] rounded-full bg-[var(--clr-gradient2)] mix-blend-screen blur-[140px]" />
      </div>

      <Toaster
        position="top-center"
        toastOptions={{
          style: {
            background: "#07110b",
            color: "#f4f4f5",
            border: `1px solid ${t.primary}33`,
            borderRadius: "1rem",
            boxShadow: `0 0 20px ${t.glowRgba}`,
          },
          success: {
            style: {
              border: "1px solid rgba(16, 185, 129, 0.25)",
              boxShadow: "0 0 20px rgba(16, 185, 129, 0.15)",
            },
            icon: <Check className="h-4 w-4 text-emerald-400" />,
          },
          error: {
            style: {
              border: "1px solid rgba(239, 68, 68, 0.2)",
              boxShadow: "0 0 20px rgba(239, 68, 68, 0.1)",
            },
            icon: <X className="h-4 w-4 text-red-400" />,
          },
        }}
      />

      <main
        className="relative z-10 mx-auto flex min-h-dvh max-w-[1200px] flex-col px-3 py-4 md:px-6 md:py-16"
        data-service={effectiveService}
      >
        {/* Top Header Bar */}
        <div className="mb-4 flex w-full shrink-0 items-center justify-between gap-2 md:mb-12">
          <Link
            href="/"
            aria-label="Home"
            className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-900/70 bg-emerald-950/50 text-emerald-400 shadow-lg shadow-black/20 transition-all duration-300 hover:scale-105 hover:bg-emerald-900/80 hover:text-emerald-300 md:h-11 md:w-11"
          >
            <Sparkles className="h-5 w-5 md:h-6 md:w-6" />
          </Link>
          <div className="flex items-center gap-2">
            {backendOnline === null ? (
              <span className="flex cursor-default items-center gap-1.5 rounded-full border border-[var(--clr-border)] bg-zinc-950/70 px-2.5 py-1 text-[10px] font-medium text-zinc-400 shadow-lg shadow-black/20 transition-all duration-300 hover:bg-zinc-800/80 hover:text-zinc-200">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-500" />
                Backend: Connecting
              </span>
            ) : backendOnline ? (
              <span className="flex cursor-default items-center gap-1.5 rounded-full border border-emerald-900/75 bg-emerald-950/50 px-2.5 py-1 text-[10px] font-medium text-emerald-300 shadow-lg shadow-black/20 transition-all duration-300 hover:bg-emerald-900/80 hover:text-emerald-100">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                Backend: Online
              </span>
            ) : (
              <span className="flex cursor-default items-center gap-1.5 rounded-full border border-red-900/75 bg-red-950/50 px-2.5 py-1 text-[10px] font-medium text-red-300 shadow-lg shadow-black/20 transition-all duration-300 hover:bg-red-900/80 hover:text-red-100">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-500" />
                Backend: Offline
              </span>
            )}
            {warpConnected === null ? (
              <span className="flex cursor-default items-center gap-1.5 rounded-full border border-[var(--clr-border)] bg-zinc-950/70 px-2.5 py-1 text-[10px] font-medium text-zinc-400 shadow-lg shadow-black/20 transition-all duration-300 hover:bg-zinc-800/80 hover:text-zinc-200">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-zinc-500" />
                WARP Proxy: Connecting
              </span>
            ) : warpConnected ? (
              <span className="flex cursor-default items-center gap-1.5 rounded-full border border-emerald-900/75 bg-emerald-950/50 px-2.5 py-1 text-[10px] font-medium text-emerald-300 shadow-lg shadow-black/20 transition-all duration-300 hover:bg-emerald-900/80 hover:text-emerald-100">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                WARP Proxy: Connected
              </span>
            ) : (
              <span className="flex cursor-default items-center gap-1.5 rounded-full border border-zinc-700/75 bg-zinc-800/50 px-2.5 py-1 text-[10px] font-medium text-zinc-400 shadow-lg shadow-black/20 transition-all duration-300 hover:bg-zinc-700/80 hover:text-zinc-200">
                <span className="h-1.5 w-1.5 rounded-full bg-zinc-500" />
                WARP Proxy: Disconnected
              </span>
            )}
            <div ref={roadmapRef} className="relative">
              <button
                type="button"
                onClick={() => setShowRoadmap((v) => !v)}
                className="flex cursor-pointer items-center gap-1.5 rounded-full border border-emerald-900/75 bg-emerald-950/50 px-2.5 py-1 text-[10px] font-medium text-emerald-300 shadow-lg shadow-black/20 transition-all duration-300 hover:bg-emerald-900/80 hover:text-emerald-100"
                aria-label="Version information"
                aria-expanded={showRoadmap}
              >
                v3.0.0
              </button>
              <div
                className={`pointer-events-none absolute right-0 top-full z-40 flex w-[min(22rem,calc(100vw-1.5rem))] flex-col rounded-2xl border border-[var(--clr-borderLight)] bg-[#020604]/40 p-4 pr-2 text-sm text-zinc-200 shadow-2xl shadow-black/70 backdrop-blur-[28px] transition-all duration-200 ${showRoadmap ? "pointer-events-auto translate-y-0 opacity-100" : "translate-y-1 opacity-0"}`}
              >
                <div className="flex max-h-[28rem] min-h-0 flex-col">
                  <ScrollArea type="auto" className="h-[26rem] max-h-[26rem] min-h-0 w-full">
                    <div className="space-y-3 pr-3">
                      <div>
                        <p className="text-[var(--clr-primaryTextMuted)]/90 text-xs font-semibold uppercase tracking-[0.2em]">
                          Version Roadmap
                        </p>
                        <div className="mt-2 space-y-2">
                          <p className="text-sm font-semibold text-zinc-100">To Do</p>
                          <div className="space-y-2">
                            {ROADMAP_TODO.map((v) => (
                              <RoadmapAccordionItem
                                key={v.label}
                                version={v}
                                isOpen={expandedVersions.has(v.label)}
                                onToggle={() => toggleVersion(v.label)}
                              />
                            ))}
                          </div>
                        </div>
                      </div>
                      <div className="h-px bg-white/70" />
                      <div>
                        <p className="text-sm font-semibold text-zinc-100">History</p>
                        <div className="mt-2 space-y-2">
                          {ROADMAP_HISTORY.map((v) => (
                            <RoadmapAccordionItem
                              key={v.label}
                              version={v}
                              isOpen={expandedVersions.has(v.label)}
                              onToggle={() => toggleVersion(v.label)}
                            />
                          ))}
                        </div>
                      </div>
                    </div>
                  </ScrollArea>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div
          className={`relative flex flex-col items-center justify-center transition-all duration-700 ease-in-out ${tracks.length > 0 ? "mb-8 md:mb-12" : "pb-12 md:pb-24"}`}
        >
          <div className="mb-8 space-y-4 text-center md:mb-10">
            <div className="mb-2 inline-flex cursor-default items-center gap-2 rounded-full border border-emerald-900/70 bg-emerald-950/70 px-3 py-1 text-xs font-medium text-emerald-200 shadow-lg shadow-black/20 transition-all duration-300 hover:bg-emerald-900/80 hover:text-emerald-100">
              <Sparkles className="h-3 w-3 text-emerald-400" />
              <span>Spotify Playlist Downloader</span>
            </div>
            <h1 className="pb-2 text-3xl font-bold leading-[1.1] tracking-tighter text-zinc-100 md:text-6xl md:leading-tight">
              Download any playlist.
            </h1>
            <p className="mx-auto max-w-lg px-2 text-base text-zinc-400 md:text-lg">
              Paste a Spotify, YouTube, or SoundCloud link below and download high-quality MP3s
              instantly.
            </p>
          </div>

          <div className="group relative z-30 w-full max-w-2xl">
            <div
              className={`absolute -inset-0.5 rounded-[2rem] ${serviceTheme[effectiveService]?.glow || "bg-[var(--clr-primaryBgLight)]"} opacity-0 blur transition duration-500 group-hover:opacity-100`}
            ></div>
            <div className="relative flex flex-col items-center rounded-3xl border border-[var(--clr-borderLight)] bg-[#0a1410]/95 p-2 shadow-2xl shadow-black/30 backdrop-blur-xl sm:flex-row">
              <div className="flex w-full items-center py-1 pl-2 pr-2">
                <div className="relative shrink-0" ref={serviceDropdownRef}>
                  <button
                    type="button"
                    onClick={() => setShowServiceDropdown(!showServiceDropdown)}
                    className="flex items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-xs font-medium text-zinc-400 transition-colors hover:bg-zinc-800/60 hover:text-zinc-200"
                  >
                    <span className="shrink-0">{serviceIcons[effectiveService]}</span>
                    <ChevronDown className="h-4 w-4 opacity-60" />
                  </button>
                  {showServiceDropdown && (
                    <div className="absolute left-0 top-full z-[9999] mt-1 w-40 rounded-xl border border-[var(--clr-border)] bg-[#0a1410] p-1 shadow-2xl shadow-black/40">
                      <div className="px-3 py-2 text-xs font-medium italic text-zinc-500">
                        Auto-detect
                      </div>
                      <div className="mx-2 my-1 border-t border-[var(--clr-border)]" />
                      {["spotify", "youtube", "soundcloud"].map((key) => {
                        const locked = playlistLink.length > 0
                        return (
                          <button
                            key={key}
                            type="button"
                            disabled={locked}
                            onClick={() => {
                              if (selectedService === key && selectedService !== "auto") {
                                setSelectedService("auto")
                              } else {
                                setSelectedService(key)
                              }
                              setShowServiceDropdown(false)
                            }}
                            className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
                              locked
                                ? "cursor-not-allowed opacity-40"
                                : effectiveService === key
                                  ? "bg-zinc-800/60 text-zinc-200"
                                  : "text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-300"
                            }`}
                          >
                            <span className="shrink-0 text-base">{serviceIcons[key]}</span>
                            <span>{serviceLabels[key]}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
                <Search className="h-5 w-5 shrink-0 text-[var(--clr-primary)]" />
                <input
                  type="text"
                  placeholder="https://open.spotify.com/playlist/..."
                  value={playlistLink}
                  onChange={(e) => {
                    const val = e.target.value
                    setPlaylistLink(val)
                    setShowServiceDropdown(false)
                    const detected = detectServiceFromUrl(val)
                    if (detected && selectedService !== "auto" && detected !== selectedService) {
                      setSelectedService("auto")
                    }
                  }}
                  onKeyDown={(e) => e.key === "Enter" && !isProcessing && handleProcess()}
                  className="w-full flex-1 border-none bg-transparent px-3 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:ring-0 md:text-base"
                />
                {playlistLink && (
                  <button
                    type="button"
                    onClick={() => setPlaylistLink("")}
                    className="mr-1 shrink-0 rounded-lg p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-300"
                    aria-label="Clear URL"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
              <button
                onClick={handleProcess}
                disabled={isProcessing || backendOnline === false}
                className={`flex w-full shrink-0 items-center justify-center gap-2 rounded-2xl px-6 py-3.5 font-semibold transition-all duration-300 active:scale-95 disabled:opacity-70 disabled:hover:scale-100 sm:w-auto md:px-8 md:py-4 md:hover:scale-105 ${
                  backendOnline === false
                    ? "cursor-not-allowed border border-red-900/50 bg-red-900/30 text-red-300"
                    : serviceTheme[effectiveService]?.btn ||
                      "bg-[var(--clr-primaryBg)]/80 hover:bg-[var(--clr-primaryDark)]/85 border border-[var(--clr-primaryDark)] text-[var(--clr-primaryText)] shadow-[0_0_20px_var(--clr-glowRgba)]"
                }`}
              >
                {isProcessing ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : backendOnline === false ? (
                  <>
                    <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-500" />
                    <span className="font-bold">Offline</span>
                  </>
                ) : (
                  <>
                    <Download className="h-5 w-5" />
                    <span className="font-bold">Fetch</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* YouTube search-as-you-type */}
          <div className="relative z-20 mt-4 w-full max-w-2xl">
            <div className="relative flex items-center rounded-2xl border border-[var(--clr-borderLight)] bg-[#0a1410]/90 px-3 py-2 shadow-xl shadow-black/20 backdrop-blur-xl">
              <Search className="h-4 w-4 shrink-0 text-red-400" />
              <input
                type="text"
                value={ytQuery}
                onChange={(e) => setYtQuery(e.target.value)}
                placeholder="Search songs on YouTube..."
                aria-label="Search songs on YouTube"
                className="w-full flex-1 border-none bg-transparent px-3 py-2 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:ring-0 md:text-base"
              />
              {ytSearchLoading && (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-zinc-400" />
              )}
              {ytQuery && !ytSearchLoading && (
                <button
                  type="button"
                  onClick={() => setYtQuery("")}
                  className="shrink-0 rounded-lg p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800/60 hover:text-zinc-300"
                  aria-label="Clear YouTube search"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            {ytSearchError && (
              <p className="mt-2 px-1 text-xs text-red-400">{ytSearchError}</p>
            )}
            {ytQuery.trim().length >= 2 &&
              (ytResults.length > 0 || ytSearchLoading) && (
                <div className="mt-2 overflow-hidden rounded-2xl border border-[var(--clr-borderSubtle)] bg-[#08110c]/95 shadow-2xl shadow-black/40 backdrop-blur-xl">
                  <div className="flex items-center justify-between border-b border-[var(--clr-borderSubtle)] px-3 py-2 text-xs text-zinc-400">
                    <span>
                      {ytSearchLoading
                        ? "Searching YouTube..."
                        : `${ytResults.length} result${ytResults.length === 1 ? "" : "s"}`}
                    </span>
                    {ytResults.length > 0 && (
                      <button
                        type="button"
                        onClick={openYtResultsAsPlaylist}
                        className="rounded-md border border-emerald-900/70 bg-emerald-950/50 px-2 py-0.5 text-[11px] font-medium text-emerald-300 transition-colors hover:bg-emerald-900/70 hover:text-emerald-100"
                      >
                        Open all in track list
                      </button>
                    )}
                  </div>
                  <div className="max-h-[320px] overflow-y-auto">
                    {ytResults.map((track) => {
                      const isCurrent = streamingTrackId === track.id
                      const isTrackPlaying = isCurrent && isPlaying
                      const isTrackLoading = isCurrent && isLoadingStream
                      return (
                        <div
                          key={track.id}
                          className="flex items-center gap-3 border-b border-white/5 px-3 py-2 last:border-b-0 hover:bg-white/5"
                        >
                          {track.cover ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={track.cover}
                              alt=""
                              className="h-10 w-10 shrink-0 rounded-md object-cover"
                            />
                          ) : (
                            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-zinc-900 text-zinc-500">
                              <Music2 className="h-4 w-4" />
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-zinc-100">
                              {track.title}
                            </p>
                            <p className="truncate text-xs text-zinc-400">
                              {track.artists}
                              {track.durationMs ? ` · ${formatDurationMs(track.durationMs)}` : ""}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => toggleStream(track)}
                            disabled={backendOnline === false}
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-emerald-900/70 bg-emerald-950/50 text-emerald-300 transition-colors hover:bg-emerald-900/70 hover:text-emerald-100 disabled:opacity-40"
                            aria-label={isTrackPlaying ? "Pause" : "Play"}
                          >
                            {isTrackLoading ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : isTrackPlaying ? (
                              <Pause className="h-4 w-4" />
                            ) : (
                              <Play className="h-4 w-4" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => downloadTrack(track)}
                            disabled={
                              backendOnline === false ||
                              isDownloadingTrack === track.id ||
                              isDownloadingAll
                            }
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-700/70 bg-zinc-900/50 text-zinc-300 transition-colors hover:bg-zinc-800/70 hover:text-zinc-100 disabled:opacity-40"
                            aria-label="Download"
                          >
                            {isDownloadingTrack === track.id ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <Download className="h-4 w-4" />
                            )}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
          </div>

          {/* Progress Indicator */}
          {(isProcessing || (downloadProgress > 0 && tracks.length === 0)) && (
            <div className="relative z-0 mt-8 w-full max-w-2xl rounded-2xl border border-[var(--clr-borderSubtle)] bg-[#0a1410]/70 p-4 backdrop-blur-md md:p-6">
              <div className="mb-3 flex items-center justify-between text-sm font-medium">
                <div className="flex items-center gap-3">
                  {isProcessing && (
                    <Loader2 className="h-5 w-5 animate-spin text-[var(--clr-primary)]" />
                  )}
                  <div className="flex flex-col gap-0.5">
                    <span className="text-white">{statusMessage}</span>
                    {isProcessing && (
                      <span className="text-xs text-zinc-500/70">
                        {scrapeProgress && scrapeProgress.total > 0
                          ? `Fetching from ${fetchedService.charAt(0).toUpperCase() + fetchedService.slice(1)}...`
                          : "Looking up playlist..."}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-3 text-zinc-300">
                  {scrapeProgress && scrapeProgress.total > 0 && (
                    <span>
                      {Math.round((scrapeProgress.completed / scrapeProgress.total) * 100)}%
                    </span>
                  )}
                  {!isProcessing && totalSongs > 0 && (
                    <span>
                      {songsDownloaded} / {totalSongs}
                    </span>
                  )}
                  {fetchElapsed > 0 && (
                    <span className="rounded-md bg-white/5 px-1.5 py-0.5 text-xs tabular-nums text-zinc-400">
                      {fetchElapsed}s
                    </span>
                  )}
                </div>
              </div>
              {isProcessing && scrapeProgress && scrapeProgress.total > 0 ? (
                <Progress
                  value={(scrapeProgress.completed / scrapeProgress.total) * 100}
                  className={progressBarClassName}
                />
              ) : isProcessing ? (
                <div className="h-3 overflow-hidden rounded-full bg-[var(--clr-progressBg)]">
                  <div className="h-full w-full animate-pulse rounded-full bg-[var(--clr-progressBar)]" />
                </div>
              ) : (
                <Progress value={downloadProgress} className={progressBarClassName} />
              )}
            </div>
          )}
        </div>

        {/* Content Area */}
        {tracks.length > 0 && (
          <div className="grid grid-cols-1 items-stretch gap-4 duration-700 animate-in fade-in slide-in-from-bottom-8 md:gap-6 lg:grid-cols-[1fr_360px]">
            {/* Track List */}
            <div className="relative z-0 mb-8 flex h-[580px] max-h-[85vh] flex-col overflow-hidden rounded-[2rem] border border-[var(--clr-borderSubtle)] bg-[#09120d]/80 shadow-2xl shadow-black/30 backdrop-blur-xl sm:h-[620px] md:h-[760px] lg:h-[760px]">
              <div className="group/header border-b border-[var(--clr-borderSubtle)] bg-[#08110c]/85 p-4 md:p-8">
                <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
                  <div className="flex min-w-0 items-center gap-3">
                    <div
                      className={`shrink-0 overflow-hidden transition-all duration-200 ${allTracksSelected ? "w-8 opacity-100 md:w-0 md:group-hover/header:w-8 md:group-hover/header:opacity-100" : "w-8 opacity-100"}`}
                    >
                      <button
                        type="button"
                        onClick={toggleAllTrackSelection}
                        disabled={isDownloadingAll}
                        className={`flex h-7 w-7 items-center justify-center rounded-lg border transition-all duration-200 disabled:opacity-50 ${
                          allTracksSelected
                            ? "bg-[var(--clr-primaryBgLight)]/80 border-[var(--clr-primaryDark)] text-[var(--clr-primaryTextLight)]"
                            : "border-[var(--clr-border)] bg-transparent text-zinc-500 hover:border-[var(--clr-primaryDark)] hover:text-[var(--clr-primaryTextLight)]"
                        }`}
                        aria-label={allTracksSelected ? "Deselect all songs" : "Select all songs"}
                      >
                        {allTracksSelected ? <Check className="h-4 w-4 stroke-[3]" /> : null}
                      </button>
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <h2 className="truncate text-xl font-bold tracking-tight text-zinc-100 md:text-2xl">
                          {playlistName || "Track List"}
                        </h2>
                        {playlistLink && (
                          <button
                            type="button"
                            onClick={handleRefreshPlaylist}
                            disabled={isProcessing || isRefreshing}
                            className="flex items-center gap-1 rounded-lg border border-emerald-900/70 bg-emerald-950/50 px-2 py-0.5 text-xs font-medium text-emerald-400 shadow-sm transition-all duration-200 hover:scale-105 hover:bg-emerald-900/80 hover:text-emerald-300 disabled:opacity-50"
                            title="Check for playlist changes on Spotify"
                          >
                            <RefreshCw
                              className={`h-3 w-3 ${isRefreshing ? "animate-spin" : ""}`}
                            />
                            <span>{isRefreshing ? "Checking..." : "Sync"}</span>
                          </button>
                        )}
                      </div>
                      <p className="mt-1 text-sm text-zinc-400">
                        {tracks.length} tracks found in this playlist
                        {fetchElapsed > 0 && (
                          <span className="text-zinc-500"> · fetched in {fetchElapsed}s</span>
                        )}
                      </p>
                    </div>
                  </div>
                  <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
                    <button
                      onClick={
                        isDownloadingIndividually ? cancelIndivDownloads : downloadAllIndividually
                      }
                      disabled={!isDownloadingIndividually && selectedDownloadTracks.length === 0}
                      className={`flex w-full items-center justify-center gap-2 rounded-xl border px-5 py-3 text-sm font-semibold transition-all duration-300 hover:scale-[1.02] disabled:opacity-50 disabled:hover:scale-100 sm:w-auto ${
                        isDownloadingIndividually
                          ? "border-red-900/70 bg-red-950/70 text-red-200 shadow-[0_0_20px_rgba(127,29,29,0.2)] hover:border-red-700/80 hover:bg-red-900/80"
                          : "bg-[var(--clr-primaryBgLight)]/70 hover:bg-[var(--clr-primaryBg)]/80 border-[var(--clr-borderLight)] text-[var(--clr-primaryTextLight)] shadow-[0_0_20px_var(--clr-shadowRgba)] hover:border-[var(--clr-primaryDark)]"
                      }`}
                    >
                      {isDownloadingIndividually ? (
                        <Square className="h-4 w-4 fill-current" />
                      ) : (
                        <Download className="h-4 w-4" />
                      )}
                      {isDownloadingIndividually ? "Cancel" : "Individually"}
                    </button>
                    <button
                      onClick={isDownloadingAll ? cancelPlaylistDownload : downloadAll}
                      disabled={!isDownloadingAll && selectedDownloadTracks.length === 0}
                      className={`flex w-full items-center justify-center gap-2 rounded-xl border px-5 py-3 text-sm font-semibold transition-all duration-300 hover:scale-[1.02] disabled:opacity-50 disabled:hover:scale-100 sm:w-auto ${
                        isDownloadingAll
                          ? "border-red-900/70 bg-red-950/70 text-red-200 shadow-[0_0_20px_rgba(127,29,29,0.2)] hover:border-red-700/80 hover:bg-red-900/80"
                          : "bg-[var(--clr-primaryBgLight)]/70 hover:bg-[var(--clr-primaryBg)]/80 border-[var(--clr-borderLight)] text-[var(--clr-primaryTextLight)] shadow-[0_0_20px_var(--clr-shadowRgba)] hover:border-[var(--clr-primaryDark)]"
                      }`}
                    >
                      {isDownloadingAll ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Download className="h-4 w-4" />
                      )}
                      {isDownloadingAll ? "Cancel ZIP" : "ZIP"}
                    </button>
                  </div>
                </div>
                {isDownloadingAll && (
                  <div className="mt-4">
                    <div className="mb-2 flex items-center justify-between text-xs font-semibold text-zinc-400">
                      <span>ZIP Download Progress</span>
                      <span className="text-[var(--clr-primaryTextMuted)]">
                        {Math.round(playlistDownloadProgress)}%
                      </span>
                    </div>
                    <Progress value={playlistDownloadProgress} className={progressBarClassName} />
                  </div>
                )}
              </div>

              <ScrollArea type="hover" className="w-full flex-1 min-h-0">
                <div className="w-full space-y-1 p-2 pr-3 md:p-4 md:pr-4">
                  {tracks.map((track, idx) => (
                    <div
                      key={track.id}
                      onClick={() => setSelectedTrack(track)}
                      className={`group relative flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-2xl border border-transparent p-2 transition-all duration-200 md:gap-4 md:p-4 ${selectedTrack?.id === track.id ? "bg-[var(--clr-primaryBgLight)]/45 border-[var(--clr-border)] shadow-[0_0_15px_var(--clr-shadowRgba)]" : "hover:border-[var(--clr-borderSubtle)] hover:bg-[#0d1913]"}`}
                    >
                      <div className="ml-auto flex shrink-0 items-center">
                        <div
                          className={`mr-2 shrink-0 overflow-hidden transition-all duration-200 ${allTracksSelected ? "w-0 opacity-0 group-hover:w-9 group-hover:opacity-100" : "w-9 opacity-100"}`}
                        >
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              toggleTrackSelection(track.id)
                            }}
                            className={`flex h-8 w-8 items-center justify-center rounded-lg border transition-all duration-200 ${
                              selectedTrackIds.includes(track.id)
                                ? "bg-[var(--clr-primaryBgLight)]/80 border-[var(--clr-primaryDark)] text-[var(--clr-primaryTextLight)]"
                                : "border-[var(--clr-border)] bg-zinc-900/70 text-zinc-500 hover:border-[var(--clr-primaryDark)] hover:text-[var(--clr-primaryTextLight)]"
                            }`}
                            aria-label={
                              selectedTrackIds.includes(track.id) ? "Deselect song" : "Select song"
                            }
                          >
                            {selectedTrackIds.includes(track.id) ? (
                              <Check className="h-4 w-4 stroke-[3]" />
                            ) : null}
                          </button>
                        </div>
                        <span
                          className={`w-5 text-center text-xs font-medium md:w-6 md:text-sm ${selectedTrack?.id === track.id ? "text-[var(--clr-primaryTextMuted)]" : "text-zinc-500 group-hover:text-zinc-400"}`}
                        >
                          {idx + 1}
                        </span>
                      </div>

                      {getTrackArtwork(track.id, track.cover) ? (
                        <div className="group/cover relative h-11 w-11 shrink-0 overflow-hidden rounded-xl shadow-md transition-transform duration-200 group-hover:translate-x-1 md:h-14 md:w-14">
                          <Image
                            src={getTrackArtwork(track.id, track.cover)}
                            alt=""
                            fill
                            className="object-cover"
                            unoptimized
                          />
                          <button
                            type="button"
                            disabled={isLoadingStream && streamingTrackId === track.id}
                            onClick={(e) => {
                              e.stopPropagation()
                              setSelectedTrack(track)
                              if (!(isLoadingStream && streamingTrackId === track.id))
                                toggleStream(track)
                            }}
                            aria-label={
                              isLoadingStream && streamingTrackId === track.id
                                ? "Loading preview"
                                : streamingTrackId === track.id && isPlaying
                                  ? "Stop preview"
                                  : "Play preview"
                            }
                            className={`absolute inset-0 flex items-center justify-center bg-black/45 backdrop-blur-[1px] transition-opacity duration-200 ${
                              streamingTrackId === track.id && (isPlaying || isLoadingStream)
                                ? "opacity-100"
                                : "opacity-0 group-hover/cover:opacity-100"
                            }`}
                          >
                            {isLoadingStream && streamingTrackId === track.id ? (
                              <div className="flex items-center justify-center gap-1">
                                <div
                                  className="animate-smooth-bounce h-5 w-1.5 rounded-full bg-[var(--clr-primary)]"
                                  style={{ animationDelay: "0ms" }}
                                />
                                <div
                                  className="animate-smooth-bounce h-7 w-1.5 rounded-full bg-[var(--clr-primary)]"
                                  style={{ animationDelay: "150ms" }}
                                />
                                <div
                                  className="animate-smooth-bounce h-4 w-1.5 rounded-full bg-[var(--clr-primary)]"
                                  style={{ animationDelay: "300ms" }}
                                />
                              </div>
                            ) : streamingTrackId === track.id && isPlaying ? (
                              <Square className="h-4 w-4 fill-[var(--clr-primary)] text-[var(--clr-primary)] drop-shadow-[0_0_6px_var(--clr-glowRgba)]" />
                            ) : (
                              <Play className="h-4 w-4 fill-[var(--clr-primary)] text-[var(--clr-primary)] drop-shadow-[0_0_6px_var(--clr-glowRgba)]" />
                            )}
                          </button>
                        </div>
                      ) : (
                        <div className="group/cover relative flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-zinc-900 transition-transform duration-200 group-hover:translate-x-1 md:h-14 md:w-14">
                          <Music2 className="h-5 w-5 text-zinc-500 md:h-6 md:w-6" />
                          <button
                            type="button"
                            disabled={isLoadingStream && streamingTrackId === track.id}
                            onClick={(e) => {
                              e.stopPropagation()
                              setSelectedTrack(track)
                              if (!(isLoadingStream && streamingTrackId === track.id))
                                toggleStream(track)
                            }}
                            aria-label={
                              isLoadingStream && streamingTrackId === track.id
                                ? "Loading preview"
                                : streamingTrackId === track.id && isPlaying
                                  ? "Stop preview"
                                  : "Play preview"
                            }
                            className={`absolute inset-0 flex items-center justify-center bg-black/45 backdrop-blur-[1px] transition-opacity duration-200 ${
                              streamingTrackId === track.id && (isPlaying || isLoadingStream)
                                ? "opacity-100"
                                : "opacity-0 group-hover/cover:opacity-100"
                            }`}
                          >
                            {isLoadingStream && streamingTrackId === track.id ? (
                              <div className="flex items-center justify-center gap-1">
                                <div
                                  className="animate-smooth-bounce h-5 w-1.5 rounded-full bg-[var(--clr-primary)]"
                                  style={{ animationDelay: "0ms" }}
                                />
                                <div
                                  className="animate-smooth-bounce h-7 w-1.5 rounded-full bg-[var(--clr-primary)]"
                                  style={{ animationDelay: "150ms" }}
                                />
                                <div
                                  className="animate-smooth-bounce h-4 w-1.5 rounded-full bg-[var(--clr-primary)]"
                                  style={{ animationDelay: "300ms" }}
                                />
                              </div>
                            ) : streamingTrackId === track.id && isPlaying ? (
                              <Square className="h-4 w-4 fill-[var(--clr-primary)] text-[var(--clr-primary)] drop-shadow-[0_0_6px_var(--clr-glowRgba)]" />
                            ) : (
                              <Play className="h-4 w-4 fill-[var(--clr-primary)] text-[var(--clr-primary)] drop-shadow-[0_0_6px_var(--clr-glowRgba)]" />
                            )}
                          </button>
                        </div>
                      )}

                      <div className="min-w-0 flex-1 transition-transform duration-200 group-hover:translate-x-1 md:pr-4">
                        <h3
                          className={`truncate text-xs font-semibold md:text-sm ${selectedTrack?.id === track.id ? "text-white" : "text-zinc-200"}`}
                        >
                          {track.title}
                        </h3>
                        <p className="mt-0.5 truncate text-xs text-zinc-400 md:text-sm">
                          {track.album}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center">
                        {trackProgress[track.id] !== undefined ? (
                          trackProgress[track.id] === -1 ? (
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                setTrackProgress((prev) => {
                                  const ns = { ...prev }
                                  delete ns[track.id]
                                  return ns
                                })
                                downloadTrack(track)
                              }}
                              className="flex shrink-0 items-center gap-1 rounded-lg border border-red-900/50 bg-red-950/40 px-3 py-1.5 text-xs font-medium text-red-300 transition-all duration-200 hover:bg-red-900/40 hover:text-red-200"
                              aria-label="Retry download"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Retry
                            </button>
                          ) : (
                            <div className="flex items-center gap-2">
                              <span className="shrink-0 text-xs font-bold tracking-wider text-[var(--clr-primaryTextMuted)] md:text-sm">
                                {Math.round(trackProgress[track.id])}%
                              </span>
                              {isDownloadingTrack === track.id ? (
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void cancelTrackDownload(track.id)
                                  }}
                                  className="flex shrink-0 transform items-center justify-center rounded-xl border border-red-900/70 bg-red-950/70 p-1.5 text-red-200 transition-all duration-300 hover:scale-110 hover:border-red-700/80 hover:bg-red-900/80 hover:text-white hover:shadow-[0_0_16px_rgba(127,29,29,0.35)] active:scale-90 md:p-2.5"
                                  aria-label="Stop download"
                                >
                                  <Square className="h-4 w-4 fill-current md:h-5 md:w-5" />
                                </button>
                              ) : trackProgress[track.id] >= 100 ? (
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    downloadTrack(track)
                                  }}
                                  className="bg-[var(--clr-primaryBgLight)]/30 hover:bg-[var(--clr-primaryBgLight)]/45 flex shrink-0 transform items-center justify-center rounded-xl border border-[var(--clr-primaryBg)] p-1.5 text-[var(--clr-primaryTextMuted)] transition-all duration-300 hover:-translate-y-0.5 hover:scale-110 hover:border-[var(--clr-primaryDark)] hover:text-[var(--clr-primaryTextLight)] hover:shadow-[0_0_15px_var(--clr-glowRgba)] active:scale-90 md:p-2.5"
                                  aria-label="Download track"
                                >
                                  <Download className="h-4 w-4 md:h-5 md:w-5" />
                                </button>
                              ) : null}
                            </div>
                          )
                        ) : isDownloadingTrack === track.id ? (
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              void cancelTrackDownload(track.id)
                            }}
                            className="flex transform items-center justify-center rounded-xl border border-red-900/70 bg-red-950/70 p-1.5 text-red-200 transition-all duration-300 hover:scale-110 hover:border-red-700/80 hover:bg-red-900/80 hover:text-white hover:shadow-[0_0_16px_rgba(127,29,29,0.35)] active:scale-90 md:p-2.5"
                            aria-label="Stop download"
                          >
                            <Square className="h-4 w-4 fill-current md:h-5 md:w-5" />
                          </button>
                        ) : (
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              downloadTrack(track)
                            }}
                            className="bg-[var(--clr-primaryBgLight)]/30 hover:bg-[var(--clr-primaryBgLight)]/45 flex transform items-center justify-center rounded-xl border border-[var(--clr-primaryBg)] p-1.5 text-[var(--clr-primaryTextMuted)] opacity-100 transition-all duration-300 hover:-translate-y-0.5 hover:scale-110 hover:border-[var(--clr-primaryDark)] hover:text-[var(--clr-primaryTextLight)] hover:shadow-[0_0_15px_var(--clr-glowRgba)] focus:opacity-100 active:scale-90 md:p-2.5"
                            aria-label="Download track"
                          >
                            <Download className="h-4 w-4 md:h-5 md:w-5" />
                          </button>
                        )}
                      </div>
                      {trackProgress[track.id] !== undefined && trackProgress[track.id] !== -1 ? (
                        <div className="bg-[var(--clr-primaryBgLight)]/70 absolute inset-x-3 bottom-0 h-px overflow-hidden rounded-full md:inset-x-4">
                          <div
                            className="h-full bg-[var(--clr-primary)] shadow-[0_0_12px_var(--clr-glowRgba)] transition-[width] duration-300"
                            style={{
                              width: `${Math.max(0, Math.min(100, trackProgress[track.id]))}%`,
                            }}
                          />
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </ScrollArea>
            </div>

            {/* Now Playing / Selection */}
            <div className="mb-8 md:sticky md:top-6 lg:h-[760px]">
              {selectedTrack ? (
                <div className="flex h-full flex-col items-center rounded-[2rem] border border-[var(--clr-borderSubtle)] bg-[#09120d]/80 p-5 text-center shadow-2xl shadow-black/30 backdrop-blur-xl duration-300 animate-in fade-in zoom-in-95 md:p-8">
                  <div className="group relative mb-8 aspect-square w-full overflow-hidden rounded-2xl shadow-2xl">
                    {getTrackArtwork(selectedTrack.id, selectedTrack.cover) ? (
                      <Image
                        src={getTrackArtwork(selectedTrack.id, selectedTrack.cover)}
                        alt=""
                        fill
                        className="object-cover transition-transform duration-700 group-hover:scale-105"
                        unoptimized
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center bg-zinc-900">
                        <Music2 className="h-20 w-20 text-zinc-600" />
                      </div>
                    )}
                    <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent opacity-0 transition-opacity duration-300 group-hover:opacity-100" />
                  </div>

                  <h3 className="mb-2 px-2 text-2xl font-bold leading-tight text-white">
                    {selectedTrack.title}
                  </h3>
                  <p
                    className={`text-base font-medium ${selectedTrack.album ? "mb-0.5" : "mb-8"} text-zinc-400`}
                  >
                    {selectedTrack.artists}
                  </p>
                  {selectedTrack.album && (
                    <p className="mb-8 text-sm font-medium text-zinc-500">{selectedTrack.album}</p>
                  )}

                  <div className="w-full space-y-3">
                    {/* Stream / Preview Player */}
                    <div className="bg-[var(--clr-primaryBgLight)]/20 w-full space-y-3 rounded-2xl border border-[var(--clr-border)] p-4">
                      <div className="flex items-center gap-3">
                        <button
                          id={`stream-btn-${selectedTrack.id}`}
                          onClick={() => toggleStream(selectedTrack)}
                          disabled={isLoadingStream && streamingTrackId !== selectedTrack.id}
                          className={`flex items-center gap-1.5 rounded-xl border px-3 py-2.5 text-sm font-semibold transition-all duration-300 hover:scale-105 active:scale-95 disabled:opacity-50 disabled:hover:scale-100 shadow-[0_0_15px_var(--clr-glowRgba)] ${
                            streamingTrackId === selectedTrack.id
                              ? "bg-[var(--clr-primaryBg)]/70 hover:bg-[var(--clr-primaryDark)]/80 border-[var(--clr-primaryDark)] text-[var(--clr-primaryTextLight)]"
                              : "bg-[var(--clr-primaryBgLight)]/20 border-[var(--clr-border)] text-zinc-300 hover:bg-zinc-800/80 hover:text-white"
                          }`}
                          aria-label={
                            streamingTrackId === selectedTrack.id && isPlaying
                              ? "Pause preview"
                              : "Play preview"
                          }
                        >
                          {isLoadingStream && streamingTrackId === selectedTrack.id ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : streamingTrackId === selectedTrack.id && isPlaying ? (
                            <Pause className="h-4 w-4 fill-current" />
                          ) : (
                            <Play className="h-4 w-4 fill-current" />
                          )}
                          <span>
                            {isLoadingStream && streamingTrackId === selectedTrack.id
                              ? "Loading…"
                              : streamingTrackId === selectedTrack.id && isPlaying
                                ? "Pause"
                                : streamingTrackId === selectedTrack.id
                                  ? "Resume"
                                  : "Preview"}
                          </span>
                          <Radio className="h-3.5 w-3.5 opacity-60" />
                        </button>
                        {streamingTrackId === selectedTrack.id && (
                          <button
                            onClick={stopStream}
                            className="rounded-xl border border-[var(--clr-border)] bg-zinc-900/50 p-2 text-zinc-400 transition-all duration-200 hover:bg-zinc-800/70 hover:text-white"
                            aria-label="Stop preview"
                          >
                            <Square className="h-3.5 w-3.5 fill-current" />
                          </button>
                        )}
                        <span className="ml-auto shrink-0 whitespace-nowrap font-mono text-xs tabular-nums text-white">
                          {streamingTrackId === selectedTrack.id && streamDuration > 0
                            ? `${Math.floor((streamProgress * streamDuration) / 60)
                                .toString()
                                .padStart(2, "0")}:${Math.floor(
                                (streamProgress * streamDuration) % 60
                              )
                                .toString()
                                .padStart(2, "0")} / ${Math.floor(streamDuration / 60)
                                .toString()
                                .padStart(2, "0")}:${Math.floor(streamDuration % 60)
                                .toString()
                                .padStart(2, "0")}`
                            : ""}
                        </span>
                      </div>
                      {streamingTrackId === selectedTrack.id && (
                        <div
                          className="relative h-1.5 w-full cursor-pointer overflow-hidden rounded-full bg-zinc-800"
                          onClick={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect()
                            seekStream((e.clientX - rect.left) / rect.width)
                          }}
                          role="slider"
                          aria-valuenow={Math.round(streamProgress * 100)}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-label="Playback position"
                        >
                          <div
                            className="h-full rounded-full bg-[var(--clr-primary)] shadow-[0_0_8px_var(--clr-glowRgba)] transition-[width] duration-200"
                            style={{ width: `${streamProgress * 100}%` }}
                          />
                        </div>
                      )}
                    </div>

                    {/* Source URL Section */}
                    <div className="w-full space-y-3 rounded-2xl border border-[var(--clr-border)] bg-zinc-900/30 p-4">
                      <div className="flex items-center justify-between">
                        <p className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
                          Audio Source
                        </p>
                        <div className="flex items-center gap-1.5">
                          {urlOverrides[selectedTrack.id] && (
                            <button
                              onClick={() => resetUrl(selectedTrack.id)}
                              className="rounded-lg p-1.5 text-zinc-500 transition-all duration-200 hover:bg-zinc-800/60 hover:text-zinc-300"
                              title="Reset to auto-detected source"
                              aria-label="Reset source"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                            </button>
                          )}
                          {!isEditingUrl ? (
                            <button
                              onClick={() => startEditingUrl(selectedTrack)}
                              className="hover:bg-[var(--clr-primaryBgLight)]/40 rounded-lg p-1.5 text-zinc-500 transition-all duration-200 hover:text-[var(--clr-primaryLight)]"
                              title="Edit source URL"
                              aria-label="Edit source URL"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          ) : (
                            <button
                              onClick={cancelEditingUrl}
                              className="rounded-lg p-1.5 text-zinc-500 transition-all duration-200 hover:bg-zinc-800/60 hover:text-zinc-300"
                              aria-label="Cancel editing"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {isEditingUrl ? (
                        <div className="space-y-2">
                          <input
                            id={`url-input-${selectedTrack.id}`}
                            type="url"
                            placeholder="https://www.youtube.com/watch?v=..."
                            value={urlDraft}
                            onChange={(e) => setUrlDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") saveUrl(selectedTrack)
                              if (e.key === "Escape") cancelEditingUrl()
                            }}
                            className="focus:ring-[var(--clr-primaryBg)]/50 w-full rounded-xl border border-[var(--clr-border)] bg-zinc-900/80 px-3 py-2 text-xs text-zinc-200 outline-none transition-all placeholder:text-zinc-600 focus:border-[var(--clr-primaryDark)] focus:ring-1"
                            autoFocus
                          />
                          <button
                            onClick={() => saveUrl(selectedTrack)}
                            disabled={isResolvingUrl}
                            className="bg-[var(--clr-primaryBg)]/70 hover:bg-[var(--clr-primaryDark)]/80 flex w-full items-center justify-center gap-2 rounded-xl border border-[var(--clr-primaryDark)] py-2 text-xs font-semibold text-[var(--clr-primaryTextLight)] transition-all duration-200 hover:scale-[1.02] disabled:opacity-60"
                          >
                            {isResolvingUrl ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Check className="h-3.5 w-3.5" />
                            )}
                            {isResolvingUrl ? "Resolving…" : "Save URL"}
                          </button>
                        </div>
                      ) : urlMeta[selectedTrack.id] ? (
                        <div className="flex items-center gap-3">
                          {urlMeta[selectedTrack.id]!.thumbnail && (
                            <div className="relative h-10 w-14 shrink-0 overflow-hidden rounded-lg border border-[var(--clr-border)]">
                              <Image
                                src={urlMeta[selectedTrack.id]!.thumbnail}
                                alt=""
                                fill
                                className="object-cover"
                                unoptimized
                              />
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-medium text-zinc-200">
                              {urlMeta[selectedTrack.id]!.title}
                            </p>
                            <p className="truncate text-[11px] text-zinc-500">
                              {urlMeta[selectedTrack.id]!.channel}
                            </p>
                          </div>
                          <a
                            href={urlOverrides[selectedTrack.id]}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="shrink-0 rounded-lg p-1.5 text-zinc-500 transition-all duration-200 hover:bg-zinc-800/60 hover:text-zinc-200"
                            aria-label="Open source"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {urlOverrides[selectedTrack.id] || selectedTrack.sourceUrl ? (
                            <>
                              <a
                                href={urlOverrides[selectedTrack.id] || selectedTrack.sourceUrl!}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="flex min-w-0 items-center gap-1.5 text-xs text-zinc-400 transition-colors hover:text-[var(--clr-primaryLight)]"
                              >
                                <ExternalLink className="h-3 w-3 shrink-0" />
                                <span className="truncate">
                                  {urlOverrides[selectedTrack.id]
                                    ? urlOverrides[selectedTrack.id]
                                    : selectedTrack.sourceUrl}
                                </span>
                              </a>
                              <a
                                href={urlOverrides[selectedTrack.id] || selectedTrack.sourceUrl!}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="group/embed relative block aspect-video w-full overflow-hidden rounded-lg border border-[var(--clr-border)]"
                              >
                                {getTrackArtwork(selectedTrack.id, selectedTrack.cover) ? (
                                  <Image
                                    src={getTrackArtwork(selectedTrack.id, selectedTrack.cover)}
                                    alt=""
                                    fill
                                    className="object-cover transition-transform duration-300 group-hover/embed:scale-105"
                                    unoptimized
                                  />
                                ) : (
                                  <div className="flex h-full w-full items-center justify-center bg-zinc-900">
                                    <Music2 className="h-6 w-6 text-zinc-600" />
                                  </div>
                                )}
                                <div className="absolute inset-0 flex items-center justify-center bg-black/20 transition-colors group-hover/embed:bg-black/40">
                                  <div className="flex h-10 w-10 items-center justify-center rounded-full bg-black/60 transition-transform group-hover/embed:scale-110">
                                    <Play className="ml-0.5 h-5 w-5 fill-white text-white" />
                                  </div>
                                </div>
                              </a>
                            </>
                          ) : null}
                        </div>
                      )}
                    </div>

                    <button
                      onClick={() => {
                        if (isDownloadingTrack === selectedTrack.id)
                          void cancelTrackDownload(selectedTrack.id)
                        else downloadTrack(selectedTrack)
                      }}
                      className={`w-full rounded-2xl py-4 ${isDownloadingTrack === selectedTrack.id ? "border border-red-900/50 bg-red-950/35 text-red-300 hover:bg-red-950/55" : serviceTheme[effectiveService]?.btn || "border border-[var(--clr-primary)] bg-[var(--clr-primaryBg)] text-[var(--clr-primaryText)] hover:bg-[var(--clr-primaryDark)]"} flex items-center justify-center gap-2 font-bold transition-all duration-300 active:scale-95 disabled:opacity-70 disabled:hover:scale-100 md:hover:scale-105`}
                    >
                      {isDownloadingTrack === selectedTrack.id ? (
                        <>
                          <Square className="h-5 w-5 fill-current" />
                          Cancel Download
                        </>
                      ) : (
                        <>
                          <Download className="h-5 w-5" />
                          Download MP3
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex h-full flex-col items-center justify-center rounded-[2rem] border border-dashed border-[var(--clr-borderSubtle)] bg-[#09120d]/55 p-8 text-center">
                  <div className="mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-zinc-900/70">
                    <Music2 className="h-10 w-10 text-zinc-600" />
                  </div>
                  <h3 className="mb-2 text-lg font-semibold text-zinc-300">No track selected</h3>
                  <p className="max-w-[200px] font-medium text-zinc-500">
                    Select a track from the list to view details and download.
                  </p>
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  )
}
